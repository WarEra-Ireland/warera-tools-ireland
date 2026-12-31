/*
 *  EMPLOYEE TRAINING  (#training)
 *
 *  Planner, Train, Hire, Employees and Companies share the same list and
 *  detail layout. The hash stores the view and the entry opened from it.
 *  Its tab and emp open the corresponding comparison in a dialog.
 *  Each tab, entry, comparison and employee opened is a step in the browser's
 *  history (writeState); a dialog's Close and a detail's way back go up it
 *  (HistoryTrail).
 *
 *  A card's price, until its careers are in, is the production points it
 *  adds over the employee's working life.
 *
 *  Data, all from the official API:
 *
 *    • Your employees: username → companies → employee.getCompanyEmployees
 *      and employee.getCompanyEstimate. These answer for any company with
 *      any key, so they go through the shared proxy. Selecting an employee
 *      fills Train, including the hand they were dealt and haven't
 *      picked from yet (pendingTraining.offers).
 *    • Product prices: each product's margin per PP (sale price minus
 *      inputs, over its production points, from the
 *      latest trades, as in the Top products) over the game's value of
 *      a PP. 1.00× is an average product.
 *
 *  What is read of a player comes through EmployeeTeam, and the values
 *  behind Next actions, with their summary for the Dashboard's card, are
 *  EmployeeSummary's: the in-game view of that summary uses both too.
 *  The tabs are modules of their own: a dealt hand in words and drawn
 *  (EmployeeHandView) and played out (EmployeeHandCareers), the Hire form
 *  (EmployeeHireForm), the Planner's rows (EmployeePriorities), and keeping
 *  the team in step with the game (EmployeeLiveSync).
 *
 *  Access: loading employees is for citizens of The Emerald Accord's member countries
 *  (checkAlliance), like
 *  the Top products. bypass=1 lifts it.
 */
const EmployeeTrainingTool = (() => {
  const EC = EmployeeCore;
  const { STAT, STAT_SHORT, statGainText, effectText } = EmployeeHandView;
  const { inSteps, nextTask } = EmployeeAssignments;
  const statShown = (k, n) => k === 'responsibility' ? respHappiness(n) : n;
  const { RARITY_NAME, words, companyIdle, employeeProfit, canAct, trainedToday, headcountCap, doneToday, untilReset, plural,
    keepVerdict, lockOf, harmText, fireOnly, odds, rankText, keepWhy, runText, countedText, respHappiness, fmtPP, signedPP, gainLabel,
    pendingHand, cardTitle, heldOf, mayQuit, CAREER_AUTO } = EmployeeSummary;
  const productName = code => ITEMS[code]?.name || words(code);

  const $calc     = document.getElementById('tr-calc-body');
  const $shell    = document.getElementById('tr-shell');
  const $inspector = document.getElementById('tr-inspector');
  const $pick     = document.getElementById('tr-pick');
  const $work     = document.getElementById('tr-work');
  const $side     = document.getElementById('tr-side');
  const $empHead  = document.getElementById('tr-emp-head');
  const $roster   = document.getElementById('tr-roster');
  const setStatus = makeStatus(document.getElementById('tr-status'));
  const steps = makeSteps(document.getElementById('tr-steps'), ['Finding user', 'Loading companies', 'Loading employees', 'Calculating total profit', 'Preparing overview']);

  const help = (label, content) => sectionHelp(label, content, { className: 'tr-section-help' });

  const profitPricingHelp = '<p>Prices use recent market trades. The buyer pays market tax on top of the price, so a sale keeps its full price. The game uses a slower price average, so its profit figures can differ.</p>';

  document.getElementById('tr-emp-help').outerHTML = help('What the numbers mean', `
    <p><strong>Profit/day</strong> is 24 hours of output at current product margins, minus wages.</p>${profitPricingHelp}
    <p>Stats show hired and trained points, then the change from traits (Production from traits costs no extra wages). <strong>Next training</strong> is the average best card of their next hand, in PP over their working life. Happiness changes output by 1% a point away from 50, and below 30 an employee may quit.</p>`);

  let mounted = false;
  // Called with a fresh snapshot() whenever the Overview redraws (watch).
  const watchers = new Set();
  // { ppValue, list: [{ code, perPP, ratio }] best first }, once loaded.
  let market = null;
  let marketLoad = null;
  // The loaded player: { username, management, companies: [{ company, employees, estimate }] }.
  let team = null;
  let busy = false;
  let assignments = null;
  const panels = {
    employees: ['employees', 'Compare employee stats'], train: ['train', 'Training cards'],
    keep: ['hire', 'Keep or replace'], hire: ['hire', 'Compare candidates'],
    assignments: ['planner', 'Plan report'], settings: ['planner', 'Plan settings'],
    products: ['companies', 'Product comparison'], managers: ['companies', 'Managers'],
  };
  // Comparisons for one employee share a picker.
  const EMP_TABS = ['train', 'keep'];
  // The open tab; emp is an employee asked for by the link, until the team loads.
  // restore: view and item are still to be shown, as `spot` left them.
  const view = { tab: 'overview', emp: null, mode: 'planner', item: null, restore: false, spot: null };
  // The background planner's latest result (EmployeeAssignments onResult).
  let plan = null, lastPlan = null, planStarting = false;
  // The planner's result, or while it runs again (or waits to, after a
  // change) its last finished one for the same team and prices.
  const currentPlan = () => plan && !plan.running ? plan : null;
  const planRunning = () => plan?.running;
  const shownPlan = () => currentPlan() || (lastPlan && lastPlan.team === team && lastPlan.market === market ? lastPlan.plan : null);
  // The team kept in step with the game, and the cards marked as taken since
  // the last load, which pause advice until the game shows the pick.
  const pageShown = () => !document.hidden && !!$shell.offsetParent;
  const liveSync = EmployeeLiveSync.create({
    get team() { return team; },
    set team(value) { team = value; },
    selected: () => input.pick,
    busy: () => busy,
    shown: pageShown,
    onWaiting: id => { if (input.pick === id) renderResult(); },
    onConfirmed: () => renderAfter(['picker', 'team']),
    ready: next => workAhead({ team: next, market, settings: assignments.settingsFor(next), plan: { running: true } }),
    onChange: () => refreshAdvice(),
  });
  const { taken } = liveSync;
  const actions = EmployeeSummary.create({
    get team() { return team; },
    get market() { return market; },
    get plan() { return plan; },
    taken,
    cardSettings: () => assignments?.cardSettings(),
    workerFactory: EmployeeAssignments.plannerWorker,
    rank: kind => pricingRank(kind),
    rerolls: () => hire.rerolls,
    keptValues: () => keptValues(),
    onPriced: () => {
      // A dealt hand's careers wait for its prices: they play each card on its plan.
      handCareers.next();
      if (hire.swapsLanded()) renderAfter(['recruitResult']);
      renderAfter({ train: ['result', 'team', 'fire'], keep: ['fire', 'result', 'team'] }[view.tab] || ['team', 'result', 'fire']);
    },
    onKept: () => renderAfter(['team', 'fire', 'side', 'recruit']),
    onHands: () => renderAfter(['recruitResult']),
    onJudged: (done, of) => hire.judged(done, of),
    judges: about => EmployeeSummary.judges(about, { workerFactory: EmployeeAssignments.plannerWorker, scripts: EmployeeAssignments.judgeScripts() }),
    // New hands on the bench take seconds to judge: kept for the day, per account.
    benchKept: EmployeeSummary.benchShelf({
      read: () => JSON.parse(localStorage.getItem(`tr-bench-hands-v1:${team?.userId}`) || 'null'),
      write: kept => localStorage.setItem(`tr-bench-hands-v1:${team?.userId}`, JSON.stringify(kept)),
    }),
  });
  // `snapshot` is the summary the Dashboard's card shows (EmployeeSummary's header has its shape).
  const { productFor, companyName, allEmployees, findEmployee, modelOf,
    plannedTool, plannedTools, plannedMove, benched, benchedWhy, actsHere, countedNames, isOff, opens, closes, planTeam, waitingHands, feedRows, trainTagged, energyCurve,
    keepRows, mismatchOf, energyNow, energyFull, energyActions, refining, teamTotals, summary: snapshot } = actions;
  // What the last load worked out, for the next one (EmployeeKeptValues). The
  // scripts' tags are in it: another version may value things differently.
  const kept = EmployeeKeptValues.create({ storage: () => localStorage, snapshotOf: EmployeeAssignments.snapshotOf, snapshotSteps: EmployeeAssignments.snapshotSteps,
    tag: [...document.querySelectorAll('script[src*="js/"]')].map(s => s.getAttribute('src')).filter(src => /employee|economy|manager/.test(src)).join() });
  const keptValues = () => team && market && assignments && !taken.size ? kept.of({ team, market, settings: assignments.cardSettings() }) : null;
  // Every dealt hand, priced and played out; the one on screen is `input`'s.
  const handCareers = EmployeeHandCareers.create({ actions, taken,
    get team() { return team; },
    get market() { return market; },
    get plan() { return plan; },
    get screen() { return input; },
    inputsFor: (emp, entry) => inputsFor(emp, entry),
    model: () => selectedModel(),
    shown: () => onPage(),
    cardSettings: () => assignments?.cardSettings(),
    rank: kind => pricingRank(kind),
    workerFactory: EmployeeAssignments.plannerWorker,
    onChange: () => renderResult(),
    onPreview: () => { if (drawPlan) renderAfter(['team']); },
    onProgress: job => {
      const el = $calc.querySelector('[data-career-progress]'), bar = $calc.querySelector('[data-career-bar]');
      if (el) el.textContent = careerProgressText(job);
      if (bar) bar.style.width = `${careerShare(job)}%`;
    },
  });

  // The events waiting for an answer, first among the Planner's rows.
  const events = EmployeeEvents.create({ actions,
    get team() { return team; },
    pending: () => !market || !!actions.refining(),
    prices: async codes => Object.fromEntries(await Promise.all(codes.map(async code => {
      if (code !== 'scraps') return [code, EC.tradePrice(trades?.of[code], trades?.at)];
      const book = await trpc('tradingOrder.getTopOrders', { itemCode: code }, { retry: true }).catch(() => null);
      return [code, Math.max(0, ...(book?.buyOrders || []).map(o => o.price)) || null];
    }))),
    workerFactory: EmployeeAssignments.plannerWorker, scripts: EmployeeAssignments.eventScripts,
    onChange: () => renderAfter(['team']),
    ui: { esc: escapeHtml, employeeLink: e => employeeLink(e), companyLink: c => companyLink(c), productIcon },
  });
  // Answered in the game meanwhile, or come since, and candidates paid for or hired: asked for again on the way back to
  // the page. With other slots to keep there is another plan.
  async function askAgain() {
    const id = team?.userId;
    if (!id || busy || !pageShown()) return;
    const { events: waiting, plans, held } = await askExtension(id);
    if (busy || team?.userId !== id) return;
    const other = events.take(id, waiting), moved = !!held && [...held].sort().join() !== [...(team.held || [])].sort().join();
    if (moved) {
      heldSlots.set(id, held);
      // A new team: a roster being read again meanwhile goes on top of it.
      team = { ...team, held };
      takePlans(id, plans);
      startPlan();
    }
    if (other || moved) renderAfter(['team']);
  }

  // --- Market: product margins over the PP value ---
  // The latest trades it was made of, { of: { item code: trades }, at }.
  let trades = null;
  let marketPending = false;
  function refreshMarket() {
    if (marketPending) return marketLoad;
    marketPending = true;
    marketLoad = EmployeeTeam.market({ sample: EC.PRICE_TRADES.sample }).then(raw => { trades = { of: raw.trades, at: raw.at }; return EmployeeSummary.marketOf(raw); })
      .then(m => { market = m; })
      .catch(err => { console.warn('[training] product prices failed', err); market = { ppValue: null, list: [], types: {}, rarity: {} }; })
      .finally(() => { marketPending = false; });
    return marketLoad;
  }
  // In place of values: a note while the prices load, or why there are none
  // (the load failed, so the market has no PP value).
  const pricesNote = () => !market ? '<p class="tr-muted">Loading prices…</p>'
    : `<p class="tr-warn">Couldn't load product prices, so nothing here can be valued.${team ? ' <button type="button" class="tr-link" data-reload>Retry</button>' : ''}</p>`;
  const companyColour = company => rarityColour(market?.rarity?.[company.itemCode]);

  // --- Calculator ---
  const traitName = EmployeeSummary.traitName;
  const traitDescription = code => (EC.TRAIT[code]?.when || 'Effect unknown for this trait.')
    .replace(/\bProd\b/g, 'Production');
  function traitHelp(code, label = traitName(code)) {
    return sectionHelp(label, escapeHtml(traitDescription(code)), { text: true, className: 'tr-trait-help' });
  }

  // A trait's rolled target: a product, a stat, or a coworker (Old Friends
  // names an employee by id).
  function argText(t) {
    if (!t.arg) return '';
    if (EC.TRAIT[t.code]?.arg === 'good') return ` (${productName(t.arg)})`;
    if (STAT[t.arg]) return ` (${STAT[t.arg]})`;
    const who = findEmployee(t.arg)?.emp.name;
    return who ? ` (${who})` : /^[0-9a-f]{24}$/.test(t.arg) ? ' (a former coworker)' : ` (${t.arg})`;
  }

  // Keep the game URL for opening a company in another tab.
  const gameLink = (company, text, profile = '') =>
    `<a href="${GAME_BASE}/company/${encodeURIComponent(company._id)}" target="_blank" rel="noopener" ${profile}>${escapeHtml(text)}</a>`;
  const companyLink = company => gameLink(company, companyName(company),
    `data-profile="companies" data-id="${escapeHtml(company._id)}"`);
  const companyLabel = company => `${companyName(company)} · ${productName(company.itemCode || '?')}`;
  function productIcon(code) {
    const name = escapeHtml(productName(code || '?'));
    const file = ITEMS[code]?.file;
    return file ? `<img class="tr-product-icon" src="images/${escapeHtml(file)}" alt="${name}" title="${name}" width="22" height="22">` : name;
  }
  // The company profile link and product icon, for use outside buttons.
  const companyLinkHtml = company => `${companyLink(company)} · ${productIcon(company.itemCode)}`;

  // The game's own icons (Material Design paths), for the hand cards.
  const GAME_ICON = {
    reroll: 'M19,8L15,12H18A6,6 0 0,1 12,18C11,18 10.03,17.75 9.2,17.3L7.74,18.76C8.97,19.54 10.43,20 12,20A8,8 0 0,0 20,12H23M6,12A6,6 0 0,1 12,6C13,6 13.97,6.25 14.8,6.7L16.26,5.24C15.03,4.46 13.57,4 12,4A8,8 0 0,0 4,12H1L5,16L9,12',
    production: 'M14.79,10.62L3.5,21.9L2.1,20.5L13.38,9.21L14.79,10.62M19.27,7.73L19.86,7.14L19.07,6.35L19.71,5.71L18.29,4.29L17.65,4.93L16.86,4.14L16.27,4.73C14.53,3.31 12.57,2.17 10.47,1.37L9.64,3.16C11.39,4.08 13,5.19 14.5,6.5L14,7L17,10L17.5,9.5C18.81,11 19.92,12.61 20.84,14.36L22.63,13.53C21.83,11.43 20.69,9.47 19.27,7.73Z',
    // Responsibility is drawn as the happiness it gives (a happy face).
    responsibility: 'M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12A10,10 0 0,0 12,2M7,9.5C7,8.7 7.7,8 8.5,8C9.3,8 10,8.7 10,9.5C10,10.3 9.3,11 8.5,11C7.7,11 7,10.3 7,9.5M12,17.23C10.25,17.23 8.71,16.5 7.81,15.42L9.23,14C9.68,14.72 10.75,15.23 12,15.23C13.25,15.23 14.32,14.72 14.77,14L16.19,15.42C15.29,16.5 13.75,17.23 12,17.23M15.5,11C14.7,11 14,10.3 14,9.5C14,8.7 14.7,8 15.5,8C16.3,8 17,8.7 17,9.5C17,10.3 16.3,11 15.5,11Z',
    luck: 'M12,11.18C15.3,8.18 17,6.64 17,4.69C17,3.19 15.75,2 14.25,2C13.39,2 12.57,2.36 12,3C11.43,2.36 10.61,2 9.69,2C8.19,2 7,3.25 7,4.75C7,6.64 8.7,8.18 12,11.18M11.18,12C8.18,8.7 6.64,7 4.69,7C3.19,7 2,8.25 2,9.75C2,10.61 2.36,11.43 3,12C2.36,12.57 2,13.39 2,14.31C2,15.81 3.25,17 4.75,17C6.64,17 8.18,15.3 11.18,12M12.83,12C15.82,15.3 17.36,17 19.31,17C20.81,17 22,15.75 22,14.25C22,13.39 21.64,12.57 21,12C21.64,11.43 22,10.61 22,9.69C22,8.19 20.75,7 19.25,7C17.36,7 15.82,8.7 12.83,12M12,12.82C8.7,15.82 7,17.36 7,19.31C7,20.81 8.25,22 9.75,22C10.61,22 11.43,21.64 12,21C12.57,21.64 13.39,22 14.31,22C15.81,22 17,20.75 17,19.25C17,17.36 15.3,15.82 12,12.82Z',
    drill: 'M20.57,14.86L22,13.43L20.57,12L17,15.57L8.43,7L12,3.43L10.57,2L9.14,3.43L7.71,2L5.57,4.14L4.14,2.71L2.71,4.14L4.14,5.57L2,7.71L3.43,9.14L2,10.57L3.43,12L7,8.43L15.57,17L12,20.57L13.43,22L14.86,20.57L16.29,22L18.43,19.86L19.86,21.29L21.29,19.86L19.86,18.43L22,16.29L20.57,14.86Z',
    wildCard: 'M19.78,3H11.22C10.55,3 10,3.55 10,4.22V8H16V14H19.78C20.45,14 21,13.45 21,12.78V4.22C21,3.55 20.45,3 19.78,3M12.44,6.67C11.76,6.67 11.21,6.12 11.21,5.44C11.21,4.76 11.76,4.21 12.44,4.21A1.23,1.23 0 0,1 13.67,5.44C13.67,6.12 13.12,6.67 12.44,6.67M18.56,12.78C17.88,12.79 17.33,12.24 17.32,11.56C17.31,10.88 17.86,10.33 18.54,10.32C19.22,10.31 19.77,10.86 19.78,11.56C19.77,12.23 19.23,12.77 18.56,12.78M18.56,6.67C17.88,6.68 17.33,6.13 17.32,5.45C17.31,4.77 17.86,4.22 18.54,4.21C19.22,4.2 19.77,4.75 19.78,5.44C19.78,6.12 19.24,6.66 18.56,6.67M4.22,10H12.78A1.22,1.22 0 0,1 14,11.22V19.78C14,20.45 13.45,21 12.78,21H4.22C3.55,21 3,20.45 3,19.78V11.22C3,10.55 3.55,10 4.22,10M8.5,14.28C7.83,14.28 7.28,14.83 7.28,15.5C7.28,16.17 7.83,16.72 8.5,16.72C9.17,16.72 9.72,16.17 9.72,15.5A1.22,1.22 0 0,0 8.5,14.28M5.44,11.22C4.77,11.22 4.22,11.77 4.22,12.44A1.22,1.22 0 0,0 5.44,13.66C6.11,13.66 6.66,13.11 6.66,12.44V12.44C6.66,11.77 6.11,11.22 5.44,11.22M11.55,17.33C10.88,17.33 10.33,17.88 10.33,18.55C10.33,19.22 10.88,19.77 11.55,19.77A1.22,1.22 0 0,0 12.77,18.55H12.77C12.77,17.88 12.23,17.34 11.56,17.33H11.55Z',
    negotiation: 'M16 12C18.76 12 21 9.76 21 7S18.76 2 16 2 11 4.24 11 7 13.24 12 16 12M21.45 17.6C21.06 17.2 20.57 17 20 17H13L10.92 16.27L11.25 15.33L13 16H15.8C16.15 16 16.43 15.86 16.66 15.63S17 15.12 17 14.81C17 14.27 16.74 13.9 16.22 13.69L8.95 11H7V20L14 22L22.03 19C22.04 18.47 21.84 18 21.45 17.6M5 11H.984V22H5V11Z',
    secondWind: 'M4,10A1,1 0 0,1 3,9A1,1 0 0,1 4,8H12A2,2 0 0,0 14,6A2,2 0 0,0 12,4C11.45,4 10.95,4.22 10.59,4.59C10.2,5 9.56,5 9.17,4.59C8.78,4.2 8.78,3.56 9.17,3.17C9.9,2.45 10.9,2 12,2A4,4 0 0,1 16,6A4,4 0 0,1 12,10H4M19,12A1,1 0 0,0 20,11A1,1 0 0,0 19,10C18.72,10 18.47,10.11 18.29,10.29C17.9,10.68 17.27,10.68 16.88,10.29C16.5,9.9 16.5,9.27 16.88,8.88C17.42,8.34 18.17,8 19,8A3,3 0 0,1 22,11A3,3 0 0,1 19,14H5A1,1 0 0,1 4,13A1,1 0 0,1 5,12H19M18,18H4A1,1 0 0,1 3,17A1,1 0 0,1 4,16H18A3,3 0 0,1 21,19A3,3 0 0,1 18,22C17.17,22 16.42,21.66 15.88,21.12C15.5,20.73 15.5,20.1 15.88,19.71C16.27,19.32 16.9,19.32 17.29,19.71C17.47,19.89 17.72,20 18,20A1,1 0 0,0 19,19A1,1 0 0,0 18,18Z',
    habit: 'M2,22V20C2,20 7,18 12,18C17,18 22,20 22,20V22H2M11.3,9.1C10.1,5.2 4,6.1 4,6.1C4,6.1 4.2,13.9 9.9,12.7C9.5,9.8 8,9 8,9C10.8,9 11,12.4 11,12.4V17C11.3,17 11.7,17 12,17C12.3,17 12.7,17 13,17V12.8C13,12.8 13,8.9 16,7.9C16,7.9 14,10.9 14,12.9C21,13.6 21,4 21,4C21,4 12.1,3 11.3,9.1Z',
    rehab: 'M17.73,12L21.71,8.04C22.1,7.65 22.1,7 21.71,6.63L17.37,2.29C17,1.9 16.35,1.9 15.96,2.29L12,6.27L8,2.29C7.8,2.1 7.55,2 7.29,2C7.04,2 6.78,2.1 6.59,2.29L2.25,6.63C1.86,7 1.86,7.65 2.25,8.04L6.23,12L2.25,16C1.86,16.39 1.86,17 2.25,17.41L6.59,21.75C7,22.14 7.61,22.14 8,21.75L12,17.77L15.96,21.75C16.16,21.95 16.41,22.04 16.67,22.04C16.93,22.04 17.18,21.94 17.38,21.75L21.72,17.41C22.11,17 22.11,16.39 21.72,16L17.73,12M12,9A1,1 0 0,1 13,10A1,1 0 0,1 12,11A1,1 0 0,1 11,10A1,1 0 0,1 12,9M7.29,10.96L3.66,7.34L7.29,3.71L10.91,7.33L7.29,10.96M10,13A1,1 0 0,1 9,12A1,1 0 0,1 10,11A1,1 0 0,1 11,12A1,1 0 0,1 10,13M12,15A1,1 0 0,1 11,14A1,1 0 0,1 12,13A1,1 0 0,1 13,14A1,1 0 0,1 12,15M14,11A1,1 0 0,1 15,12A1,1 0 0,1 14,13A1,1 0 0,1 13,12A1,1 0 0,1 14,11M16.66,20.34L13.03,16.72L16.66,13.09L20.28,16.71L16.66,20.34Z',
    mentoring: 'M12,3L1,9L12,15L21,10.09V17H23V9M5,13.18V17.18L12,21L19,17.18V13.18L12,17L5,13.18Z',
    rehabAll: 'M19.36,2.72L20.78,4.14L15.06,9.85C16.13,11.39 16.28,13.24 15.38,14.44L9.06,8.12C10.26,7.22 12.11,7.37 13.65,8.44L19.36,2.72M5.93,17.57C3.92,15.56 2.69,13.16 2.35,10.92L7.23,8.83L14.67,16.27L12.58,21.15C10.34,20.81 7.94,19.58 5.93,17.57Z',
    question: 'M10,19H13V22H10V19M12,2C17.35,2.22 19.68,7.62 16.5,11.67C15.67,12.67 14.33,13.33 13.67,14.17C13,15 13,16 13,17H10C10,15.33 10,13.92 10.67,12.92C11.33,11.92 12.67,11.33 13.5,10.67C15.92,8.43 15.32,5.26 12,5A3,3 0 0,0 9,8H6A6,6 0 0,1 12,2Z',
    arrow: 'M14 16.94V12.94H5.08L5.05 10.93H14V6.94L19 11.94Z',
    morale: 'M12,21.35L10.55,20.03C5.4,15.36 2,12.27 2,8.5C2,5.41 4.42,3 7.5,3C9.24,3 10.91,3.81 12,5.08C13.09,3.81 14.76,3 16.5,3C19.58,3 22,5.41 22,8.5C22,12.27 18.6,15.36 13.45,20.03L12,21.35Z',
    energy: 'M7,2V13H10V22L17,10H13L17,2H7Z',
    career: 'M12,20A8,8 0 0,0 20,12A8,8 0 0,0 12,4A8,8 0 0,0 4,12A8,8 0 0,0 12,20M12,2A10,10 0 0,1 22,12A10,10 0 0,1 12,22C6.47,22 2,17.5 2,12A10,10 0 0,1 12,2M12.5,7V12.25L17,14.92L16.25,16.15L11,13V7H12.5Z',
    // Card faces: wage (Negotiation) and training potential (Second wind).
    wage: 'M12 5C7.031 5 2 6.546 2 9.5S7.031 14 12 14c4.97 0 10-1.546 10-4.5S16.97 5 12 5zm-5 9.938v3c1.237.299 2.605.482 4 .541v-3a21.166 21.166 0 0 1-4-.541zm6 .54v3a20.994 20.994 0 0 0 4-.541v-3a20.994 20.994 0 0 1-4 .541zm6-1.181v3c1.801-.755 3-1.857 3-3.297v-3c0 1.44-1.199 2.542-3 3.297zm-14 3v-3C3.2 13.542 2 12.439 2 11v3c0 1.439 1.2 2.542 3 3.297z',
    potential: 'M21.33,12.91C21.42,14.46 20.71,15.95 19.44,16.86L20.21,18.35C20.44,18.8 20.47,19.33 20.27,19.8C20.08,20.27 19.69,20.64 19.21,20.8L18.42,21.05C18.25,21.11 18.06,21.14 17.88,21.14C17.37,21.14 16.89,20.91 16.56,20.5L14.44,18C13.55,17.85 12.71,17.47 12,16.9C11.5,17.05 11,17.13 10.5,17.13C9.62,17.13 8.74,16.86 8,16.34C7.47,16.5 6.93,16.57 6.38,16.56C5.59,16.57 4.81,16.41 4.08,16.11C2.65,15.47 1.7,14.07 1.65,12.5C1.57,11.78 1.69,11.05 2,10.39C1.71,9.64 1.68,8.82 1.93,8.06C2.3,7.11 3,6.32 3.87,5.82C4.45,4.13 6.08,3 7.87,3.12C9.47,1.62 11.92,1.46 13.7,2.75C14.12,2.64 14.56,2.58 15,2.58C16.36,2.55 17.65,3.15 18.5,4.22C20.54,4.75 22,6.57 22.08,8.69C22.13,9.8 21.83,10.89 21.22,11.82C21.29,12.18 21.33,12.54 21.33,12.91M16.33,11.5C16.9,11.57 17.35,12 17.35,12.57A1,1 0 0,1 16.35,13.57H15.72C15.4,14.47 14.84,15.26 14.1,15.86C14.35,15.95 14.61,16 14.87,16.07C20,16 19.4,12.87 19.4,12.82C19.34,11.39 18.14,10.27 16.71,10.33A1,1 0 0,1 15.71,9.33A1,1 0 0,1 16.71,8.33C17.94,8.36 19.12,8.82 20.04,9.63C20.09,9.34 20.12,9.04 20.12,8.74C20.06,7.5 19.5,6.42 17.25,6.21C16,3.25 12.85,4.89 12.85,5.81V5.81C12.82,6.04 13.06,6.53 13.1,6.56A1,1 0 0,1 14.1,7.56C14.1,8.11 13.65,8.56 13.1,8.56V8.56C12.57,8.54 12.07,8.34 11.67,8C11.19,8.31 10.64,8.5 10.07,8.56V8.56C9.5,8.61 9.03,8.21 9,7.66C8.92,7.1 9.33,6.61 9.88,6.56C10.04,6.54 10.82,6.42 10.82,5.79V5.79C10.82,5.13 11.07,4.5 11.5,4C10.58,3.75 9.59,4.08 8.59,5.29C6.75,5 6,5.25 5.45,7.2C4.5,7.67 4,8 3.78,9C4.86,8.78 5.97,8.87 7,9.25C7.5,9.44 7.78,10 7.59,10.54C7.4,11.06 6.82,11.32 6.3,11.13C5.57,10.81 4.75,10.79 4,11.07C3.68,11.34 3.68,11.9 3.68,12.34C3.68,13.08 4.05,13.77 4.68,14.17C5.21,14.44 5.8,14.58 6.39,14.57C6.24,14.31 6.11,14.04 6,13.76C5.81,13.22 6.1,12.63 6.64,12.44C7.18,12.25 7.77,12.54 7.96,13.08C8.36,14.22 9.38,15 10.58,15.13C11.95,15.06 13.17,14.25 13.77,13C14,11.62 15.11,11.5 16.33,11.5M18.33,18.97L17.71,17.67L17,17.83L18,19.08L18.33,18.97M13.68,10.36C13.7,9.83 13.3,9.38 12.77,9.33C12.06,9.29 11.37,9.53 10.84,10C10.27,10.58 9.97,11.38 10,12.19A1,1 0 0,0 11,13.19C11.57,13.19 12,12.74 12,12.19C12,11.92 12.07,11.65 12.23,11.43C12.35,11.33 12.5,11.28 12.66,11.28C13.21,11.31 13.68,10.9 13.68,10.36Z',
  };
  // Not on the cards: a hand to recruit from, someone leaving, someone hired and an open slot.
  GAME_ICON.recruit = 'M15,14C12.33,14 7,15.33 7,18V20H23V18C23,15.33 17.67,14 15,14M6,10V7H4V10H1V12H4V15H6V12H9V10M15,12A4,4 0 0,0 19,8A4,4 0 0,0 15,4A4,4 0 0,0 11,8A4,4 0 0,0 15,12Z';
  GAME_ICON.dismiss = 'M15,14C12.33,14 7,15.33 7,18V20H23V18C23,15.33 17.67,14 15,14M1,10V12H9V10M15,12A4,4 0 0,0 19,8A4,4 0 0,0 15,4A4,4 0 0,0 11,8A4,4 0 0,0 15,12Z';
  GAME_ICON.hired = 'M21.1,12.5L22.5,13.91L15.97,20.5L12.5,17L13.9,15.59L15.97,17.67L21.1,12.5M10,17L13,20H3V18C3,15.79 6.58,14 11,14L12.89,14.11L10,17M11,4A4,4 0 0,1 15,8A4,4 0 0,1 11,12A4,4 0 0,1 7,8A4,4 0 0,1 11,4Z';
  GAME_ICON.slot = 'M12,4A4,4 0 0,1 16,8A4,4 0 0,1 12,12A4,4 0 0,1 8,8A4,4 0 0,1 12,4M12,6A2,2 0 0,0 10,8A2,2 0 0,0 12,10A2,2 0 0,0 14,8A2,2 0 0,0 12,6M12,13C14.67,13 20,14.33 20,17V20H4V17C4,14.33 9.33,13 12,13M12,14.9C9.03,14.9 5.9,16.36 5.9,17V18.1H18.1V17C18.1,16.36 14.97,14.9 12,14.9Z';
  GAME_ICON.habitPair = GAME_ICON.habit;
  const gameIcon = (name, cls = '') => GAME_ICON[name]
    ? `<svg class="tr-gi${cls ? ` ${cls}` : ''}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${GAME_ICON[name]}"/></svg>` : '';

  // A trait as the game's badge: its icon on a shape that its colour picks,
  // shaded from the colour into dark grey over a dark outline and drop.
  // Unknown or unchosen traits get the grey "?" circle.
  const BADGE_SHAPE = {
    circle: 'M50,1A49,49 0 1,1 49.99,1Z',
    triangle: 'M58.58 11.73L96.22 80.44Q104.8 96.11 86.93 96.11L13.07 96.11Q-4.8 96.11 3.78 80.44L41.42 11.73Q50 -3.95 58.58 11.73Z',
    hexagon: 'M57.22 3.09L87.02 20.29Q94.25 24.46 94.25 32.8L94.25 67.2Q94.25 75.54 87.02 79.71L57.22 96.91Q50 101.09 42.78 96.91L12.98 79.71Q5.75 75.54 5.75 67.2L5.75 32.8Q5.75 24.46 12.98 20.29L42.78 3.09Q50 -1.09 57.22 3.09Z',
    losange: 'M64.63 8.32L91.68 35.37Q106.32 50 91.68 64.63L64.63 91.68Q50 106.32 35.37 91.68L8.32 64.63Q-6.32 50 8.32 35.37L35.37 8.32Q50 -6.32 64.63 8.32Z',
  };
  // Per colour: shape, body colour (shaded to dark grey) and icon colour.
  const BADGE_COLOUR = {
    emerald: ['circle', '#0A3D28', '#66BA91'], amber: ['triangle', '#403111', '#BFA269'],
    blue: ['hexagon', '#173065', '#76A4FF'], red: ['losange', '#581B1D', '#F37E7D'], gray: ['circle', '#23373B', '#89AEB5'],
  };
  function traitBadge(code, size = 30, label = 'Random trait') {
    const [colour, icon] = EMPLOYEE_TRAIT_ICONS[code] || ['gray', GAME_ICON.question];
    const [shape, body, ink] = BADGE_COLOUR[colour];
    const d = BADGE_SHAPE[shape], edge = 200 / size, grad = `tr-badge-${colour}`, iconBox = 100 * (size > 24 ? 16 : 12) / size;
    const name = code ? escapeHtml(traitName(code)) : label;
    return `<svg class="tr-trait-badge" width="${size}" height="${size}" viewBox="0 0 100 100" role="img" aria-label="${name}"><title>${name}</title>
      <linearGradient id="${grad}" gradientUnits="userSpaceOnUse" x1="0" y1="100" x2="100" y2="0"><stop offset="0" stop-color="${body}"/><stop offset="1" stop-color="#121C1E"/></linearGradient>
      <path d="${d}" fill="#090E0F" stroke="#090E0F" stroke-width="${edge}" transform="translate(0 ${100 / size})"/><path d="${d}" fill="#090E0F" stroke="#090E0F" stroke-width="${edge}"/><path d="${d}" fill="url(#${grad})"/>
      <svg x="${50 - iconBox / 2}" y="${50 - iconBox / 2}" width="${iconBox}" height="${iconBox}" viewBox="0 0 24 24"><path d="${icon}" fill="${ink}"/></svg></svg>`;
  }

  const coworkerName = id => findEmployee(id)?.emp.name || 'a coworker';
  // Who the hand on screen was dealt to, as EmployeeHandView words it.
  const handOn = () => ({ id: input.pick, who: input.who, team: planTeam(), place: actions.countedAt(input.pick), companyName, coworker: coworkerName, subject: employee,
    disabled: !!findEmployee(input.pick)?.entry.company.disabledAt, horizon: assignments?.cardSettings().horizon });

  // The card in a hand slot, with its trait(s) chosen.
  const slotCard = slot => EmployeeSummary.slotCard(slot, input.hand.rarity);

  // The selected employee's figures for the calculator's text (inputsFor),
  // with the hand they were dealt (pendingHand) or null. Set by useEmployee.
  let input = { pick: '', hand: null };

  // One line over the hand, for what the employee header doesn't say: cards
  // that couldn't be read, or no hand drawn yet.
  function dealtNote() {
    const hand = input.hand, emp = findEmployee(input.pick).emp;
    const reload = label => `<button type="button" class="tr-link" data-reload>${label}</button>`;
    const text = hand ? hand.missing && `${plural(hand.missing, 'card')} couldn't be read. ${reload('Reload')} to try again.`
      : !doneToday(emp) && (emp.potentialMax || 0) > (emp.potential || 0) && `No hand yet. Draw one in the game; it shows here when you come back to this page.`;
    return text ? `<p class="tr-calc-sub tr-dealt">${text}</p>` : '';
  }

  // The one employee picker, over the employee tabs: the loaded employees by
  // company, with previous and next.
  const DISABLED_BADGE = '<span class="tr-badge tr-badge-mismatch" title="Its employees don\'t work, age, train or get paid there">Disabled</span>';
  const disabledTag = company => company.disabledAt ? ` ${DISABLED_BADGE}` : '';
  // What the assignment plan does with a company, where it turns it on or off.
  const planTag = company => closes(company._id) ? ' <span class="tr-badge tr-badge-close" title="Its employees stop working">Plan disables it</span>'
    : opens(company._id) ? ' <span class="tr-badge tr-badge-train" title="Its employees work again">Plan enables it</span>' : '';
  const awayNow = emp => EmployeeSummaryCard.awayText(EC.awayOf(emp));
  const awayTag = emp => {
    const away = awayNow(emp);
    return away ? ` <span class="tr-badge tr-badge-mismatch" title="${escapeHtml(away.title)}">${away.text}</span>` : '';
  };
  // Train and Keep or replace, for someone away: what the figures count.
  const awayNote = emp => {
    const away = awayNow(emp), name = escapeHtml(emp.name);
    return !away ? '' : `<p class="tr-calc-sub">${away.back ? `${name} is away until ${away.back}. These figures count no work and no wage for them until then.`
      : `${name} is away, and the game didn't say until when. These figures count them as at work.`}</p>`;
  };
  // Train and Keep or replace, for an employee of a disabled company.
  const idlePlan = ({ emp, entry }) => {
    const to = plannedMove(emp._id)?.to;
    return !opens(entry.company._id) && !to ? 'plans which companies run and who works in them'
      : isOff(to || entry.company._id) ? 'has the plan, which leaves them without work'
      : to ? `has the plan, which moves them to ${escapeHtml(nameOf(to))}` : 'has the plan, which enables it';
  };
  const idleNote = ({ emp, entry }, what) => `<p class="tr-muted">${escapeHtml(emp.name)}'s company, ${companyLinkHtml(entry.company)}, is disabled, so they don't work, age, train or get paid there. ${what} once they're in a working company. The <button type="button" class="tr-link" data-go-tab="assignments">Assignments</button> tab ${idlePlan({ emp, entry })}.</p>`;
  // Their hand, if one waits: the game shows it but lets nobody pick from it there.
  const idleHand = emp => {
    const hand = pendingHand(emp);
    return hand ? `<p class="tr-calc-sub">${escapeHtml(emp.name)}'s ${RARITY_NAME[hand.rarity]} hand waits until then: the game doesn't let you pick a card in a disabled company.</p>` : '';
  };
  function renderPicker() {
    $work.hidden = $pick.hidden = !EMP_TABS.includes(view.tab) || !team;
    if ($pick.hidden) return;
    renderSide();
    renderEmpHead();
    const options = team.companies.filter(x => x.employees.length).map(({ company, employees }) =>
      `<optgroup label="${escapeHtml(companyLabel(company))}${company.disabledAt ? ' · disabled' : ''}">${employees.map(emp => {
        const left = (emp.potentialMax || 0) - (emp.potential || 0);
        const notes = [`Prod ${emp.base?.production ?? '?'}`, `${left} left`,
          ...(pendingHand(emp) ? ['hand waiting'] : trainedToday(emp) ? ['trained'] : []), ...(awayNow(emp) ? [awayNow(emp).text] : [])];
        return `<option value="${emp._id}"${emp._id === input.pick ? ' selected' : ''}>${escapeHtml(`${emp.name} · ${notes.join(' · ')}`)}</option>`;
      }).join('')}</optgroup>`).join('');
    $pick.innerHTML = `<button type="button" class="tr-pick-step" data-step="-1" aria-label="Previous employee">‹</button>
      <select data-pick aria-label="Employee">${options}</select>
      <button type="button" class="tr-pick-step" data-step="1" aria-label="Next employee">›</button>`;
  }

  // The selected employee's model, kept while the session, the employee and
  // the energy curve stay the same: every card on screen reads it.
  let selectedMemo = { key: [] };
  function selectedModel() {
    const key = [actions.sessionFor(input.pick), findEmployee(input.pick).emp, energyCurve()];
    if (!key.every((k, i) => k === selectedMemo.key[i])) selectedMemo = { key, model: modelOf(key[1], { energy: key[2] }) };
    return selectedMemo.model;
  }
  const employee = () => selectedModel().employee;
  const context = () => selectedModel().context;

  const moneyOf = v => {
    if (!market?.ppValue) return null;
    const m = v * market.ppValue;
    return `${m < 0 ? '−' : ''}${Figures.num(Math.abs(m), 1)} money`;
  };
  // Handy and Improviser hang on holding a tool.
  const TOOL_TRAITS = ['handy', 'improviser'];
  // What the workers take first follows the open tab: on Train, the hand
  // on screen, the keep step, then the other hands; elsewhere, the energy
  // feed behind Next actions comes first, then the keep step (whose last
  // pass waits for the feed). The Hire tab's swaps come first while it is
  // open, and with the keep step otherwise.
  const pricingRank = kind => kind === 'swaps' ? (view.tab === 'hire' ? 0 : pricingRank('keep'))
    : (view.tab === 'train' ? { selected: 0, keep: 1, hands: 2, feed: 3 } : { feed: 0, keep: 1, selected: 2, hands: 3 })[kind];
  // `counted`: whether the values count the plan done, everyone where it puts them.
  function pricingLabel(batch, kept, counted) {
    const where = counted ? 'where the plan puts them' : 'where they are';
    if (batch.status === 'pending') return `Recalculating with employee moves. Until it finishes, values assume everyone stays ${where}, so the pick may change.`;
    if (batch.status === 'fallback') return `Values assume everyone stays ${where}. ${batch.reason}`;
    const group = batch.result.groups[0];
    if (kept) return `Values cover your workforce's next ${group.horizon} days with everyone ${where}: with ${input.who} in a disabled company, their cards would be worth nothing. Second Wind and Luck include future trainings at today's card values. ${energyText()} ${group.warnings.join(' ')}`;
    return `Values cover your workforce's next ${group.horizon} days and allow for moving employees and tools. The planner tried ${group.coverage.tested} of ${group.coverage.total} nearby arrangements. Plan without the card: ${group.baseline.description}. It counts no future hires. Second Wind and Luck include future trainings at today's card values. ${energyText()} ${group.warnings.join(' ')}`;
  }
  function quoteDetail(q, kept, counted) {
    const where = counted ? 'where the plan puts them' : 'where they are';
    if (q.value === null) return q.note || 'Not priced.';
    if (kept) return `${signedPP(q.stay ?? q.value)} PP with everyone ${where}. ${q.leftOut ? `Leaves out ${traitName(q.leftOut)}. ` : ''}${q.note || ''}`;
    const plans = q.outcomes.length ? [...new Set(q.outcomes.map(o => o.plan.description))].join(' / ') : q.plan.description;
    return `${signedPP(q.stay)} PP with everyone ${where}, ${signedPP(q.value)} PP with ${counted ? 'the best moves from there' : 'the planned moves'}, ${signedPP(q.value - q.stay)} of it from the moves. Plan: ${plans}. ${q.leftOut ? `Leaves out ${traitName(q.leftOut)}. ` : ''}${q.note || ''}`;
  }

  function blockedText(blocks) {
    if (!blocks?.length) return '';
    const list = blocks.map(b => `${escapeHtml(traitName(b.code))} (~${fmtPP(b.value)} PP)`);
    return `<div class="tr-gc-note tr-warn" title="These habits conflict with a trait this card gives, so no later training can offer them. The values are what each would be worth to ${escapeHtml(input.who)} as a habit now. The card value above leaves this out; the career simulation below counts it.">Blocks ${EmployeeSummary.namesOf(list)} in future hands</div>`;
  }

  // The hand on screen with its values, and what they rest on in words.
  function pricedHand() {
    const rows = handCareers.priced(), { shown } = rows;
    if (shown.status === 'done') rows.forEach((row, i) => { row.detail = quoteDetail(shown.result.groups[0].quotes[i], rows.kept, rows.counted); });
    rows.scope = pricingLabel(shown, rows.kept, rows.counted);
    return rows;
  }

  // A card's face as the game draws it: a big hero icon with the gain beside
  // it, then a caption and the before → after line.
  const heroIcon = (name, cls) => `<span class="tr-gc-hero-icon ${cls}">${gameIcon(name)}</span>`;
  const crossed = html => `<span class="tr-gc-crossed">${html}</span>`;
  // What a card is about, as one picture: its stat, its traits, the wage or the potential.
  function cardHero(c) {
    if (c.card === 'retrain') return `${heroIcon(c.stat, `tr-stat-${c.stat}`)}${gameIcon('arrow', 'tr-gc-arrow')}${heroIcon(c.to, `tr-stat-${c.to}`)}`;
    if (c.stat) return heroIcon(c.stat, `tr-stat-${c.stat}`);
    if (c.card === 'negotiation' || c.card === 'longContract') return heroIcon('wage', 'tr-gc-good');
    if (c.card === 'secondWind' || c.card === 'healthKick') return heroIcon('potential', 'tr-gc-grey');
    if (c.card === 'reroll' || c.card === 'doubleDown') return heroIcon('reroll', 'tr-tier');
    if (c.card === 'mentoring') return c.code && c.to
      ? `<span class="tr-gc-from">${traitBadge(c.code, 20)}</span>${gameIcon('arrow', 'tr-gc-arrow')}${traitBadge(c.to)}` : heroIcon('mentoring', 'tr-tier');
    if (c.card === 'rehab') return crossed(traitBadge(c.code));
    if (c.card === 'rehabAll') return crossed(traitBadge(null));
    if (c.card === 'habitPair') return c.codes.map(code => traitBadge(code)).join('');
    return traitBadge(c.card === 'wildCard' ? null : c.code);
  }
  const beforeAfter = (a, b) => `<div class="tr-gc-change">${a}${gameIcon('arrow', 'tr-gc-arrow')}${b}</div>`;
  // The wage a card leaves the employee with, or null where theirs isn't known.
  function wageAfter(c) {
    const wage = findEmployee(input.pick)?.emp.wage;
    return Number.isFinite(wage) ? EC.cardOutcomes({ ...employee(), wage }, c)[0]?.employee.wage : null;
  }
  function cardFace(c) {
    const face = (hero, caption, { gain = '', detail = '' } = {}) => `<div class="tr-gc-hero">${hero}${gain ? `<span class="tr-gc-gain">${gain}</span>` : ''}</div>
      <div class="tr-gc-divider"><i></i></div>
      <div class="tr-gc-caption">${caption}</div>${detail ? `<div class="tr-gc-detail">${detail}</div>` : ''}`;
    if (c.card === 'reroll') return face(cardHero(c), 'New hand', { detail: 'Rolls the rarity again. Uses no energy or potential.' });
    if (c.card === 'drill') {
      const stat = v => `<span class="tr-stat-${c.stat}">${gameIcon(c.stat)}${v}</span>`;
      const gain = n => `<span class="tr-stat-${c.stat}">+${n}</span>`;
      if (c.stat === 'responsibility') {
        // The game shows the employee's happiness now and after, capped at 100.
        const now = Number.isFinite(input.happiness) ? Math.round(input.happiness) : null;
        return face(cardHero(c), 'Happiness', { gain: gain(respHappiness(c.delta)),
          detail: now == null ? '' : beforeAfter(stat(now), stat(Math.min(100, now + respHappiness(c.delta)))) });
      }
      const now = c.stat === 'production' ? input.production + input.traitProduction + input.extraProduction : input[c.stat];
      return face(cardHero(c), STAT[c.stat], { gain: gain(c.delta),
        detail: Number.isFinite(now) ? beforeAfter(stat(now), stat(now + c.delta)) : '' });
    }
    if (c.card === 'negotiation' || c.card === 'longContract') {
      const after = wageAfter(c);
      const wage = n => `<span class="tr-gc-wage">${gameIcon('wage')}${Figures.num(n, 4)}</span>`;
      const [caption, drop] = c.card === 'negotiation' ? ['Expected wage', `${Math.round(c.drop * 100)}%`] : [`Locked in for ${EmployeeModel.CFG.cards.longContractDays} days`, c.drop];
      return face(cardHero(c), caption, { gain: `<span class="tr-gc-good">−${drop}</span>`,
        detail: Number.isFinite(after) ? beforeAfter(wage(findEmployee(input.pick).emp.wage), wage(after)) : '' });
    }
    if (c.card === 'secondWind') {
      const emp = findEmployee(input.pick)?.emp;
      const pot = max => `<span class="tr-gc-pot">${gameIcon('potential')}${emp.potential || 0}/${max}</span>`;
      return face(cardHero(c), 'Training potential', { gain: `<span class="tr-gc-grey">+${c.gain}</span>`,
        detail: Number.isFinite(emp?.potentialMax) ? beforeAfter(pot(emp.potentialMax), pot(emp.potentialMax + c.gain)) : '' });
    }
    if (['cram', 'longShot', 'cutCorners', 'studyBuddy'].includes(c.card)) {
      const shown = statShown(c.stat, c.delta);
      const gain = `<span class="tr-stat-${c.stat}">+${shown}</span>`;
      const detail = { cram: 'One training session less', longShot: `${EmployeeHandView.longShotPct(employee())}% chance, nothing on a miss`,
        cutCorners: c.code ? `${traitBadge(c.code, 20)} ${escapeHtml(traitName(c.code))}` : '',
        studyBuddy: `+${shown} for ${escapeHtml(coworkerName(c.coworker))} too` }[c.card];
      return face(cardHero(c), STAT[c.stat], { gain, detail });
    }
    if (c.card === 'retrain') return face(cardHero(c),
      `${STAT[c.stat]} to ${STAT[c.to]}`, { detail: `${c.delta} points move` });
    if (c.card === 'healthKick') {
      const emp = findEmployee(input.pick)?.emp;
      return face(cardHero(c), 'One year younger', { gain: `<span class="tr-gc-good">−${c.delta}</span>`,
        detail: Number.isFinite(emp?.age) ? `Age ${emp.age} → ${emp.age - c.delta}, a day more before retiring` : '' });
    }
    if (c.card === 'doubleDown') return face(cardHero(c), 'Next hand is never Common', { detail: 'Nothing now' });
    if (c.card === 'mentoring') return face(cardHero(c), c.code && c.to ? escapeHtml(traitName(c.to)) : 'Moves a trait one step up its ladder');
    if (c.card === 'wildCard') {
      const risk = EC.wildCardRisk(input.traits.map(t => t.code), input.gender);
      return face(cardHero(c), `Random trait, +${EmployeeModel.CFG.wildCardStatGain} to a random stat`, { detail: risk == null ? '' : `${Math.round(100 * risk)}% chance of a bad trait` });
    }
    if (c.card === 'rehab') return face(cardHero(c), `Remove ${escapeHtml(traitName(c.code))}`);
    if (c.card === 'rehabAll') return face(cardHero(c), 'Remove every bad trait');
    if (c.card === 'habitPair') return face(cardHero(c), c.codes.map(code => escapeHtml(traitName(code))).join(' and '));
    return face(cardHero(c), escapeHtml(traitName(c.code)));
  }

  function cardWage(c) {
    if (!(c.card === 'drill' && c.stat === 'production')) return '';
    const after = wageAfter(c);
    if (!Number.isFinite(after)) return '';
    return `<div class="tr-gc-note">Wage /h: ${Figures.num(findEmployee(input.pick).emp.wage, 4)} → ${Figures.num(after, 4)}</div>`;
  }

  // The card's daily profit as the game shows it (today, at the game's own
  // prices), or '' when the game shows none or its prices haven't loaded.
  function gameDailyText(c) {
    const wage = findEmployee(input.pick)?.emp?.wage;
    const v = EC.gameDailyProfit({ ...employee(), ...(Number.isFinite(wage) ? { wage } : {}) }, c, context(), market?.gameMargin?.[input.product], market?.ppValue);
    // The game shows two decimals and hides a change that rounds to nothing.
    if (v == null || Math.abs(v) < 0.005) return '';
    return `<div class="tr-gc-note" title="The daily profit the game shows on this card: today's extra output at the game's own price, minus the wage change, over 24 hours. The game's price is a slow average, so it can differ from the market price the value above uses. That value also counts specialization growth, aging, coworkers and future trainings.">Game: ${v < 0 ? '−' : '+'}₿${Figures.num(Math.abs(v))}/day</div>`;
  }

  // The hand as the game shows it, with each card's figure as a footer.
  function handCards(hand, pick, running) {
    return EmployeeHandView.cards(hand, pick, handOn(), { rarity: input.hand?.rarity, ppValue: market?.ppValue, running, esc: escapeHtml, icon: gameIcon,
      face: x => `${cardFace(x.c)}${cardWage(x.c)}
        ${x.c.card === 'mentoring' ? (x.c.to ? traitHelp(x.c.to, 'Trait effect') : '') : x.c.code ? traitHelp(x.c.code, 'Trait effect') : (x.c.codes || []).map(code => traitHelp(code)).join('')}
        ${blockedText(x.blocks)}`,
      footer: x => gameDailyText(x.c) });
  }

  // --- Career simulation: the panel under the hand (EmployeeHandCareers) ---
  const careerLabel = c => `${cardTitle(c)}: ${effectText(c, handOn())}`;
  const careerShare = job => (100 * (job.start + job.completed) / (job.start + job.count)).toFixed(1);
  const careerProgressText = job => `Simulating careers: ${Figures.num(job.start + job.completed)} of ${Figures.num(job.start + job.count)}…`;
  // How long a run takes, roughly.
  const aboutTime = ms => ms < 1500 ? 'a second or so' : ms < 90e3 ? `about ${Math.round(ms / 1000)} s` : `about ${Math.round(ms / 60e3)} min`;

  // Under the hand: how many careers the figures rest on, More careers
  // (which only narrows the ranges) and the figures over the working life.
  let careerChartOpen = false, drawnChart = null;
  function careerControls() {
    const job = handCareers.current();
    const s = job?.stats, slots = input.hand?.slots || [];
    // A line per card the careers played: its arms weighed as its figure.
    const rows = s ? [...new Set(job.arms)].filter(slot => slot !== null).map(slot => ({ slot, c: slotCard(slots[slot]), arms: EmployeeSummary.careerArms(job, slot) }))
      .filter(r => r.c && r.arms) : [];
    const next = s ? s.n * 3 : 0;
    const controls = job?.running
      ? `<span data-career-progress role="status">${careerProgressText(job)}</span> <button type="button" data-career-cancel>Cancel</button>
        <div class="tr-cs-bar" aria-hidden="true"><i data-career-bar style="width:${careerShare(job)}%"></i></div>`
      : s ? `<span>${Figures.num(s.n)} careers</span>
        <button type="button" data-career title="${Figures.num(next)} more careers, which halve each card's range">More careers${job.msPerCareer ? ` · ${aboutTime(job.msPerCareer * next)}` : ''}</button>`
        : handCareers.waiting() ? '' : '<button type="button" data-career>Run careers</button>';
    const chart = s && rows.length ? `<button type="button" data-career-chart aria-expanded="${careerChartOpen}">${careerChartOpen ? 'Hide over time' : 'Over time'}</button>` : '';
    return `<div class="tr-career">
      <div class="tr-cs-controls">${controls}${chart}
        ${help('How the careers work', `Each card's figure plays out the employee's whole working life from today, once for each card in this hand and once for taking nothing, with the same random draws, and averages the difference. Each card is played with the moves its price counts, made today: the plan your team follows without the card, or, for a card whose price plans the team again around it (marked "counts a new plan"), that plan, less what its moves cost the rest of the team. A Wild card is played with the moves each trait it can give calls for, weighed by its chance; traits whose moves it reaches less than one time in ten count at their price instead, and so do all but the likeliest of the plans its traits call for, which saves most of the wait and changes little. Nobody moves after that. Someone the plan moves into a disabled company is played where they work now, since nothing happens to them there. Until the assignment plan has finished, the careers play where everyone is now. Reroll keeps its price: each card of a new hand would take its own moves. A card that gives a coworker trait (Trainer, Lucky Charm, Jinx) on a plan of its own is played without that plan and marked "new plan not counted": the careers don't play the coworkers' training. The dealt hand gets ${CAREER_AUTO} careers to start with; until they are in, each card shows its price. The employee trains as often as their daily training allowance lets them (Trainer coworkers raise it), whenever a +1 drill or the average hand would earn more than the energy is worth. Where none does and no card of the hand pays without one, the careers can't tell the cards apart, and the figures stay the prices. Each hand comes from the game's card pool at your Luck and Management odds, and the careers take the card with the highest career value. They take Reroll when a fresh hand is worth more (at most ${EmployeeModel.MAX_REROLLS} in a row), and Wild Card lands on one of its outcomes at random. Each extra training from Second Wind is worth a fresh hand's expected best card, where a further Second Wind counts as nothing, so chains end. The whisker on a card's bar is the 95% range of the sampling error; CLOSE marks a card the careers can't yet tell from the one to take, and a loss they can't tell from nothing reads "about 0". More careers runs three times as many again, which halves the ranges. The careers leave out random events, quitting and price changes.`)}
        ${job?.error ? ` <span class="tr-warn">${escapeHtml(job.error)}</span>` : ''}</div>
      ${careerChartOpen && rows.length ? careerChart(job, rows) : ''}
    </div>`;
  }

  // Mean cumulative PP against taking nothing, by working day, a line per card.
  function careerChart(job, rows) {
    const s = job.stats, days = s.curve[0].length;
    if (days < 1) return '';
    // A plan's cost to the team is spread evenly over the working days.
    const curveOf = ({ weights, pair, cost }) => s.curve[0].map((_, d) => (pair ? s.curve[pair[0]][d] - s.curve[pair[1]][d]
      : weights.reduce((sum, w, k) => sum + w * s.curve[k][d], 0)) / s.n - cost * (d + 1) / days);
    const series = rows.map(r => ({ ...r, values: [0, ...curveOf(r.arms)] }));
    const all = series.flatMap(x => x.values);
    const min = Math.min(0, ...all), max = Math.max(0, ...all);
    // Drawn at the box's own width, so text stays at its CSS size on phones.
    const W = Math.round(Math.max(300, Math.min(1200, ($calc.clientWidth || 640) - 26))), H = 220, L = 44, T = 10, B = 26;
    const narrow = W < 480;
    const on = handOn();
    const short = c => c.card !== 'drill' ? cardTitle(c) : narrow ? effectText(c, on) : `${cardTitle(c)} ${effectText(c, on)}`;
    // Room for the longest end label (about 6.2px a character at 11px).
    const R = Math.min(Math.round(W * 0.4), 14 + Math.max(...series.map(sr => short(sr.c).length)) * 6.2);
    const step = 10 ** Math.floor(Math.log10(Math.max(1e-9, (max - min) / 4)));
    const tick = [1, 2, 5, 10].map(m => m * step).find(t => (max - min) / t <= 5);
    // The axis runs from tick to tick, so every value sits inside the grid.
    const lo = Math.floor(min / tick - 1e-9) * tick, hi = Math.max(lo + tick, Math.ceil(max / tick - 1e-9) * tick);
    const x = d => L + d / days * (W - L - R), y = v => T + (hi - v) / (hi - lo) * (H - T - B);
    const yTicks = [];
    for (let v = lo; v <= hi + tick / 2; v += tick) yTicks.push(Math.abs(v) < tick / 2 ? 0 : v);
    const tickText = v => v === 0 ? '0' : tick >= 1 ? `${v < 0 ? '−' : ''}${Figures.num(Math.abs(v), 0)}` : signedPP(v);
    const dayStep = [1, 2, 5, 10, 20, 50].find(t => days / t <= (narrow ? 5 : 8)) || 100;
    const xTicks = [];
    for (let d = 0; d <= days; d += dayStep) xTicks.push(d);
    // End labels, nudged apart so they never overlap.
    const labels = series.map(sr => ({ sr, y: y(sr.values[days]) })).sort((a, b) => a.y - b.y);
    for (let i = 1; i < labels.length; i++) labels[i].y = Math.max(labels[i].y, labels[i - 1].y + 13);
    for (let i = labels.length - 1; i >= 0; i--) labels[i].y = Math.min(labels[i].y, i === labels.length - 1 ? H - B : labels[i + 1].y - 13);
    drawnChart = { series: series.map(sr => ({ label: careerLabel(sr.c), slot: sr.slot, values: sr.values })), days, x0: L, x1: W - R, width: W };
    return `<div class="tr-cs-chart">
      <div class="tr-gc-note">Average cumulative PP against taking nothing, by working day</div>
      <div class="tr-cs-legend">${series.map(sr => `<span><i class="tr-cs-key tr-cs-${sr.slot}" aria-hidden="true"></i>${escapeHtml(careerLabel(sr.c))}</span>`).join('')}</div>
      <div class="tr-cs-plot">
      <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Average cumulative career PP against taking nothing, by working day, for each card. The cards above show the final values.">
        ${yTicks.map(v => `<line class="grid${v === 0 ? ' zero' : ''}" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${tickText(v)}</text>`).join('')}
        ${xTicks.map(d => `<text class="axis" x="${x(d)}" y="${H - 8}" text-anchor="middle">${d}</text>`).join('')}
        <text class="axis" x="${W - R}" y="${H - 8}" text-anchor="start" dx="6">days</text>
        ${series.map(sr => `<polyline class="tr-cs-line tr-cs-${sr.slot}" points="${sr.values.map((v, d) => `${x(d).toFixed(1)},${y(v).toFixed(1)}`).join(' ')}"/>`).join('')}
        ${labels.map(l => `<text class="label" x="${W - R + 6}" y="${l.y + 4}">${escapeHtml(short(l.sr.c))}</text>`).join('')}
        <line class="cross" data-career-cross x1="0" x2="0" y1="${T}" y2="${H - B}" hidden/>
      </svg>
      <div class="tr-cs-tip" data-career-tip hidden></div>
      </div>
    </div>`;
  }
  // The chart is drawn at its box's pixel width, so a resize redraws it.
  let careerResizeTimer = 0;
  function careerResize() {
    clearTimeout(careerResizeTimer);
    careerResizeTimer = setTimeout(() => {
      const panel = $calc.querySelector('.tr-career');
      if (panel && handCareers.current()?.stats) panel.outerHTML = careerControls();
    }, 150);
  }
  function careerHover(ev) {
    const plot = ev.target.closest?.('.tr-cs-plot'), chart = drawnChart;
    const tip = $calc.querySelector('[data-career-tip]'), cross = $calc.querySelector('[data-career-cross]');
    if (!tip || !cross) return;
    if (!plot || !chart) { tip.hidden = true; cross.setAttribute('hidden', ''); return; }
    const box = plot.querySelector('svg').getBoundingClientRect(), scale = box.width / chart.width;
    const px = (ev.clientX - box.left) / scale;
    const day = Math.round(Math.max(0, Math.min(1, (px - chart.x0) / (chart.x1 - chart.x0))) * chart.days);
    const cx = chart.x0 + day / chart.days * (chart.x1 - chart.x0);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.removeAttribute('hidden');
    tip.innerHTML = `<strong>Day ${day}</strong>${chart.series.map(sr => `<div><i class="tr-cs-key tr-cs-${sr.slot}" aria-hidden="true"></i>${escapeHtml(sr.label)}: ${signedPP(sr.values[day])} PP</div>`).join('')}`;
    tip.hidden = false;
    // Beside the crosshair, on the side away from the end labels when it can.
    const area = plot.getBoundingClientRect(), at = box.left - area.left + cx * scale;
    // Kept inside the box: on narrow screens it may sit over the crosshair.
    const w = tip.offsetWidth, before = at - 12 - w, after = at + 12;
    const left = cx > (chart.x0 + chart.x1) / 2 ? (before >= 0 ? before : after) : (after + w <= area.width ? after : before);
    tip.style.left = `${Math.max(0, Math.min(area.width - w, left))}px`;
  }

  function renderResult() {
    handCareers.follow();
    if (!findEmployee(input.pick)) return;
    const t = taken.get(input.pick);
    if (t) {
      const wait = t.gaveUp ? `The game hasn't recorded a pick yet. Pick the card in the game, then <button type="button" class="tr-link" data-confirm>check again</button>.`
        : `Waiting for the game to record it; checking every ${EmployeeLiveSync.CONFIRM_EVERY_MS / 1000} seconds. <button type="button" class="tr-link" data-confirm>Check now</button>`;
      $calc.innerHTML = `<p class="tr-emp-took" role="status" tabindex="-1"><strong>Took ${escapeHtml(t.text)}.</strong> This records your choice; it does not choose a card in the game. Recommendations resume once the game shows the pick. ${wait} Or <button type="button" class="tr-link" data-reload>reload everything</button>.</p>`;
      return;
    }
    if (taken.size) { $calc.innerHTML = '<p class="tr-warn">You recorded a training choice. Reload from the game before comparing more cards.</p>'; return; }
    const sel = findEmployee(input.pick);
    if (!canAct(sel.emp, sel.entry)) { $calc.innerHTML = idleNote(sel, 'You can compare their training cards here') + idleHand(sel.emp); return; }
    if (!market?.ppValue) { $calc.innerHTML = pricesNote(); return; }
    const e = employee();
    const ctx = context();
    const days = EC.workingDays(e);
    const profit = EC.hourlyProfit(e, ctx);
    const who = escapeHtml(input.who);
    // Warnings only; the employee header covers the rest.
    const warnings = [
      profit < 0 && `${who} is losing money on this product.`,
      days <= input.potentialLeft / input.trainingsPerDay && `${who} retires before using up their potential, so Second Wind is wasted.`,
    ].filter(Boolean);
    const hand = pricedHand();
    const v = EmployeeHandView.verdict(hand, handCareers.current, handOn());
    const running = handCareers.waiting(), { confirmed } = liveSync;
    const done = confirmed?.emp === input.pick ? `<p class="tr-calc-sub tr-confirmed">The game recorded ${escapeHtml(confirmedText(confirmed))}.</p>` : '';
    const note = done + dealtNote();

    $calc.innerHTML = `
      ${note ? `<div class="tr-hand">${note}</div>` : ''}
      ${toolLine(hand)}
      ${hand.length ? refineLine(hand, v.pick, running) + awayNote(sel.emp) : ''}
      ${v.notes.map(n => `<p class="tr-calc-sub${v.best ? ' tr-verdict-note' : ''}">${escapeHtml(n)}</p>`).join('')}
      ${hand.length ? `<div class="tr-hand-row">${handCards(hand, v.pick, running)}
        ${help('What the card values mean', `Each figure comes from the careers once they are in (How the careers work, below the cards); until then it is the card's price, worked out as follows. Each value is the extra profit per day the card adds, at the PP money value, averaged over the employee's remaining working days. Below it are the production points the card adds before retirement, counting coworkers and moves between your companies. ${escapeHtml(hand.scope)} Wild card averages every trait it can give with equal weight, leaving out traits the employee has, conflicting traits, traits for the other gender and partner traits. It adds +${EmployeeModel.CFG.wildCardStatGain} to a random stat, each stat equally likely. Recruiter scouts one hand a day for any of your companies, rolled as if you had 5 more Management levels: it counts on each day a seat opens in one of your companies before the employee retires (a seat that is empty now, or an employee's when they retire) and your other Recruiters' scouts don't cover it already, and is worth 0 when none does. The Recruit still costs its energy. When Two new habits gives a trait this tool can't price, such as Trainer when you have no energy to train, it shows the other trait's value as "at least". Wages use hired and trained Production; Negotiation and Long contract reduce wage expectation before Greedy or Modest applies. Cram counts the training it costs and Double down the better next hand, each as a fresh hand later in the working life, net of its energy. Long shot is its gain times its chance. Health kick is a day's profit, the day it adds before retiring. Study buddy adds the coworker's +1 in their company. Long contract counts a planned move for them as made before the card, so move them first. It doesn't count that they can't be moved or fired for the ${EmployeeModel.CFG.cards.longContractDays} days after. ${toolboxHelp()} "Game" is the daily profit the game shows on the card. It counts only today's change, at the game's own price, so it differs from the career average.`)}</div>
      ${careerControls()}` : ''}
      ${warnings.length ? `<ul class="tr-facts">${warnings.map(w => `<li class="tr-warn">${w}</li>`).join('')}</ul>` : ''}`;
  }

  // One line over the hand, always there so the hand below doesn't move:
  // a progress bar while values may still change, then what they rest on.
  function refineLine(hand, pick, running) {
    const { busy, text } = EmployeeHandView.refineLine(hand, pick, { planning: !!plan?.running, planned: !!plan && !plan.running,
      tools: Object.keys(plannedTools()).length > 0, careers: running ? CAREER_AUTO : 0 });
    return `<div class="tr-refine${busy ? '' : ' is-done'}" role="status"><span>${escapeHtml(text)}</span>${busy ? EmployeeAssignments.busyBar() : '<div class="tr-refine-bar" aria-hidden="true"></div>'}</div>`;
  }

  // Over a hand where holding a tool changes a card's value (the employee
  // holds Handy or Improviser, or a card gives or takes one): which tool the
  // values count.
  function toolLine(hand) {
    const { emp } = findEmployee(input.pick);
    if (hand.kept) return '';
    const codes = hand.flatMap(({ c }) => c.card === 'habitPair' ? c.codes : c.card === 'mentoring' ? [c.code, c.to]
      : c.card === 'habit' || c.card === 'rehab' ? [c.code] : []);
    if (emp.toolItem || ![...(emp.traits || []).map(t => t.code), ...codes].some(code => TOOL_TRAITS.includes(code))) return '';
    const who = escapeHtml(emp.name), planned = plannedTool(emp._id);
    const text = planned ? `The assignment plan gives ${who} ${escapeHtml(planned.name)}; card values count it.`
      : plan?.running ? 'The assignment plan is still placing your tools.'
        : `Card values allow for handing ${who} a tool from your companies or your spares.`;
    return `<p class="tr-tool-for tr-muted">${text}</p>`;
  }

  // --- Your employees ---
  /* The account's tools from its transaction log (EmployeeTeam.toolLog
   * and EmployeeAssignments.toolLogOf), saved per account as it reads: the
   * first load reads many places in the log at once, a later load reads
   * only newer pages, and a read that stopped carries on where it was.
   * Every tool shares one read per account, and a whole one is kept as long
   * as market answers are, or until the next refresh; `onProgress(at)`
   * hears how far back it has read. The game's own list, where the browser
   * extension has it (askExtension), sets the log right. */
  const toolReads = new Map();
  /* The browser extension's in-game tools see what the site can't: the
   * game's own list of the player's tools, the plan they show, the
   * events waiting for an answer and where a slot is kept for a hire: a
   * hand that is paid for can't be hired from once its company is full.
   * Asked for a player's, the extension answers in the page: { tools,
   * plans, events, held }, `held` those companies' ids, `tools` as EmployeeAssignments.toolLogOf takes it, `plans` as
   * EmployeeKeptPlan's take does and `events` as EmployeeEvents' does, each
   * null where it has none. Where nobody
   * hears the question there is no extension, and nothing to wait for. */
  const EXTENSION_MS = 1000;
  const askExtension = userId => new Promise(resolve => {
    const done = ({ tools = null, plans = null, events = null, slots = null } = {}) => {
      document.removeEventListener('irish-tools:kept', hear);
      clearTimeout(late);
      resolve({ tools: Number.isFinite(tools?.at) && Array.isArray(tools.tools) ? tools : null, plans, events, held: Array.isArray(slots?.companies) ? slots.companies : null });
    };
    const hear = e => { const kept = JSON.parse(e.detail); if (kept.userId === userId) done(kept); };
    const late = setTimeout(done, EXTENSION_MS);
    document.addEventListener('irish-tools:kept', hear);
    if (document.dispatchEvent(new CustomEvent('irish-tools:ask', { detail: userId, cancelable: true }))) done();
  });
  // The plan worked out here an hour ago would be shown instead.
  const takePlans = (userId, plans) => { if (plans && EmployeeKeptPlan.shelf(() => localStorage, userId).take(plans)) kept.drop(userId, 'plan'); };
  // Where the last answer kept a slot, by player: the page's own load has it though the log can't be read.
  const heldSlots = new Map();
  async function loadToolLog(userId, onProgress = null) {
    const { tools: mine, plans, events: waiting, held } = await askExtension(userId);
    events.take(userId, waiting);
    heldSlots.set(userId, held);
    takePlans(userId, plans);
    let read = toolReads.get(userId);
    if (!read || read.until <= Date.now() || read.generation !== toolCacheGeneration) {
      const listeners = new Set();
      const promise = EmployeeTeam.toolLog(userId, { toolCodes: codes => codes.filter(code => EmployeeModel.toolTypeOfCode(code)),
        load: key => localStorage.getItem(key), save: (key, text) => localStorage.setItem(key, text),
        onProgress: at => listeners.forEach(fn => fn(at)),
      }).then(({ rows, complete, at, error }) => {
        if (complete && !error) started.until = Date.now() + MARKET_TTL_MS;
        else forget();
        return { complete, rows, at };
      }).catch(error => { forget(); throw error; });
      const started = read = { promise, listeners, until: Infinity, generation: toolCacheGeneration };
      const forget = () => { if (toolReads.get(userId) === started) toolReads.delete(userId); };
      toolReads.set(userId, read);
    }
    if (onProgress) read.listeners.add(onProgress);
    const log = await read.promise;
    return { ...log, owned: EmployeeAssignments.toolLogOf(userId, log.rows, mine), mine, held };
  }

  // `onAllowed`: called once the player has passed the alliance check, before anything else is asked for.
  async function loadTeam(username, onAllowed) {
    const user = await EmployeeTeam.player(username, steps.setStep);
    onAllowed();
    const { companies, missing } = await EmployeeTeam.companies(user, steps.setStep);
    // The tool history reads alongside; once the rest is in, the employees
    // step waits for it and says how far back it has read.
    let toolsAt = '', toolsShown = false, toolsDone = false;
    const showTools = () => steps.setStep(3, 'active', { sub: 'Reading your tool history',
      count: toolsAt ? `back to ${Figures.day(toolsAt)}` : '' });
    const toolLog = loadToolLog(user._id, at => { toolsAt = at; if (toolsShown) showTools(); })
      .catch(err => { console.warn('[training] tool history failed', err); return null; })
      .finally(() => { toolsDone = true; });
    const reading = EmployeeTeam.staff(companies, steps.setStep);
    steps.setStep(4, 'active', { sub: 'Loading output history and prices' });
    // Profit often finishes first; it ticks off after employees so the list reads in order.
    let profitSub = '';
    const by = companies.map(c => ({ companyId: c._id }));
    const [staff, offers, pointValues, totalProfit] = await Promise.all([
      reading,
      // An open manager position, if any (public).
      trpcMany('managerOffer.getByCompanyId', by),
      // PP per hour one Management point adds in each company (needs a token: proxy).
      trpcManyValues('employee.getManagerPointValue', by),
      ProductPickerTool.loadModel(user, (_n, state, detail) => {
        if (state === 'active') steps.setStep(4, 'active', detail);
      }).then(m => {
        // The Overview names the companies missing from the team itself.
        const summary = { ...ProductPickerTool.incomeSummary(m), missing: ProductPickerTool.missingText(m, { named: missing }), projectedSelfWork: ProductPickerTool.selfWorkProjection(m) };
        profitSub = summary.statsMissing ? 'Work history unavailable' : summary.unpriced ? 'Some products unpriced' : summary.missing || missing.length ? 'Some companies or managers didn\'t load' : 'Profit and self-work estimate ready';
        steps.setStep(4, 'active', { sub: 'Waiting for employees', count: '' });
        return summary;
      }).catch(() => {
        profitSub = 'Total profit unavailable; continuing with employees';
        return null;
      }),
    ]);
    const managerIds = [...new Set(staff.managers.map(contract => contract?.user).filter(Boolean))];
    const [incomeTax, managerProfiles] = await Promise.all([
      EmployeeTeam.incomeTaxes(user, staff.regions),
      trpcManyValues('user.getUserLite', managerIds.map(userId => ({ userId }))),
    ]);
    const managerUser = Object.fromEntries(managerIds.map((id, i) => [id, managerProfiles[i]]));
    if (!toolsDone) { toolsShown = true; showTools(); }
    const tools = await toolLog;
    steps.setStep(3, 'done', { sub: '', count: `${staff.rosters.reduce((n, roster) => n + (roster?.length || 0), 0)} employees` });
    steps.setStep(4, 'done', { sub: profitSub, count: '' });
    const team = EconomySnapshot.teamOf({ user, missing, homeIncomeTax: incomeTax[user.country], toolLog: tools, held: heldSlots.get(user._id),
      companies: EmployeeTeam.entries(companies, staff, incomeTax).map((entry, i) => ({ ...entry,
        managerUser: managerUser[entry.manager?.user] || null,
        managerOffer: offers[i]?.status === 'fulfilled' ? offers[i].value || null : undefined,
        productionPerPoint: pointValues[i]?.productionPerPoint ?? null })) });
    return { ...team, totalProfit };
  }

  // What the calculator's text shows of an employee, from the API: `base`
  // Production includes trained points, and own traits' flat Production and
  // the rest (Rival, Mentor, coworkers) come on top. The rules read the
  // employee's model instead (modelOf).
  function inputsFor(emp, entry) {
    const hired = emp.base?.production || 0;
    const total = emp.breakdown?.production?.total ?? hired;
    const traitProduction = EC.ownTraitProduction(emp);
    // Gender, traits and the trainings left: what the hand's cards read (EmployeeSummary.heldOf).
    return {
      ...heldOf(emp),
      who: emp.name,
      production: hired,
      traitProduction,
      extraProduction: total - hired - traitProduction,
      luck: emp.breakdown?.luck?.total ?? emp.base?.luck ?? 0,
      happiness: emp.happinessBreakdown?.value ?? null,
      trainingsPerDay: EmployeeAssignments.trainingsADay(emp, entry),
      product: productFor(entry.company.itemCode) ? entry.company.itemCode : 'average',
    };
  }
  // Hired plus trained Production.
  const paidProd = x => x.base?.production ?? 0;


  // --- Planner summary and training values ---
  const energyFullText = () => EmployeeSummaryCard.fullText(energyFull());
  function updateEnergyTile() {
    const metric = $shell.querySelector('.trq-energy');
    if (metric && team) {
      const current = energyNow(), max = team.energyBar?.max;
      const text = current == null ? '—' : current + (max ? ' / ' + max : '');
      if (metric.textContent !== text) metric.textContent = text;
    }
    const tile = $shell.querySelector('#tr-energy');
    if (!tile) return;
    const energy = energyNow(), bar = team.energyBar;
    tile.querySelector('strong').textContent = `${energy}${bar?.max ? ` / ${bar.max}` : ''}`;
    tile.querySelector('em').textContent = energyFullText();
  }

  function actionsStatus(pending) {
    const text = pending === 'plan' ? 'The planner is comparing assignments'
      : pending === 'values' ? 'Valuing trainings with employee moves' : 'Working out who is worth keeping';
    const order = actions.feed.carried && !plan?.running ? 'The last values stay until it finishes.' : 'The order may change.';
    return `<div class="tr-refine" role="status"><span>${text}… ${order}</span>${EmployeeAssignments.busyBar()}</div>`;
  }

  // Flags for an employee's row: Keep or replace verdict, mismatch, away, a
  // hand waiting, one of the top trainings, trained today.
  // Verdicts by employee, for their badges and tables: none for someone the
  // plan leaves in a disabled company, where there is nothing to do.
  const verdictsOf = () => new Map(keepRows().filter(r => !benched(r.emp._id)).map(r => [r.emp._id, { v: keepVerdict(r), once: onceText(r), opens: r.once?.opens, lock: lockFor(r) }]));
  // What keeps someone marked Fire or Replace where they work now from being fired yet, else null.
  const lockFor = r => !r.once && ['fire', 'replace'].includes(keepVerdict(r)) ? lockOf(r.emp) : null;
  const lockText = lock => `${lock.contract ? 'On a Long contract' : 'Just hired'}, so you can fire them from ${utcDay(lock.until)}.`;
  // When a verdict holds, for someone who works only once the plan is
  // carried out, as text; '' for anyone who works now.
  const onceText = r => !r.once ? '' : r.once.opens ? `once ${nameOf(r.once.company)} is on` : `once they are in ${nameOf(r.once.company)}`;
  const nameOf = id => companyName(team.companies.find(x => x.company._id === id)?.company || {});
  function flagsOf(emp, entry, verdicts, topTrain) {
    const { v, once, opens: on, lock } = verdicts.get(emp._id) || {};
    return [
      v && v !== 'keep' ? `<span class="tr-badge tr-badge-${lock ? v === 'fire' ? 'later' : 'replace-later' : v}"${once || lock ? ` title="${escapeHtml(lock ? lockText(lock) : capitalised(once))}"` : ''}>${VERDICT[v]}${lock ? ' later' : once ? on ? ' once on' : ' once moved' : ''}</span>` : '',
      mismatchOf(emp, entry.company) ? `<span class="tr-badge tr-badge-mismatch" title="${escapeHtml(mismatchOf(emp, entry.company))}">Mismatch</span>` : '',
      awayTag(emp),
      pendingHand(emp) ? '<span class="tr-badge tr-badge-hand">Hand</span>'
        : doneToday(emp) ? '<span class="tr-badge">Trained</span>'
          : topTrain.has(emp._id) ? '<span class="tr-badge tr-badge-train">Train</span>' : '',
    ].join('');
  }

  // --- Hiring ---
  let countries = null;   // [{ _id, name }] by name, once loaded
  let countriesLoad = null;
  /** Reads the country list, once; a failed read is tried again with the next account. */
  function loadCountries() {
    countriesLoad ??= trpc('country.getAllCountries', {}, { retry: true })
      .then(list => { countries = (list || []).map(c => ({ _id: c._id, name: c.name, code: c.code })).sort((a, b) => a.name.localeCompare(b.name)); })
      .catch(err => { console.warn('[training] countries failed', err); countries = []; countriesLoad = null; })
      .finally(() => renderHire());
  }
  const hire = EmployeeHireForm.create(document.getElementById('tr-recruit-body'), { actions, taken,
    get team() { return team; },
    get market() { return market; },
    get countries() { return countries; },
    rank: kind => pricingRank(kind),
    // The reroll count prices Next actions' Recruit rows and Keep or replace too.
    onRerolls: () => { renderTeam(); renderFire(); },
    inSteps, onPlaces: () => renderAfter(['recruitPlaces']),
    ui: { esc: escapeHtml, help, productName, productIcon, companyColour, disabledTag, gameIcon, argText, moneyOf, pricesNote, toolboxHelp: () => toolboxHelp() },
  });
  // An offer held to one country's citizens, named when the country list has loaded.
  const citizensOnly = id => {
    const name = countries?.find(c => c._id === id)?.name;
    return name ? `, for citizens of ${theCountry(name)}` : ", for one country's citizens";
  };
  function energyText() {
    const curve = energyCurve();
    if (!curve.length) return '';
    const later = curve.at(-1) !== curve[0] ? `, ${signedPP(curve.at(-1))} PP once your team's training potential runs out` : '';
    return `Second Wind's extra trainings count only what they add over what their energy would earn that day, which is ${signedPP(curve[0])} PP per 10 energy now${later}.`;
  }
  // --- Keep or replace ---
  // For the help texts: what a toolbox counts as on every tab, with the
  // money it comes to for the workforce loaded now.
  function toolboxHelp() {
    const value = actions.toolboxValue();
    return `Luck finds toolboxes while an employee works. A toolbox counts as what its tool scraps earn when they are crafted into tools for your employees, plus the steel its tool saves when your employees use tools of its rarity${
      value > 0 ? `: ${Figures.num(value, 1)} money now` : ''}. Tools move freely between your employees and companies, so this counts your whole workforce. Tool scraps can't be sold, so the more toolboxes your companies find, the less each one counts for. This is the long-run value: it assumes your employees hold the tools your toolboxes can keep them in, not the tools they hold today.`;
  }
  // Panes left undrawn while hidden, drawn when opened.
  const stalePanes = new Set();
  const paneHidden = name => !!$shell.querySelector(`[data-pane="${name}"]`)?.hidden;
  // The Hire form, or the part of it `draw` draws. What a hire is worth takes
  // seconds to work out, so not before the tab is opened.
  function renderHire(draw = hire.render) {
    if (paneHidden('hire')) { stalePanes.add('hire'); return; }
    if (stalePanes.delete('hire')) draw = hire.render;
    draw();
  }
  // Redraws queued after a change, one per task so the page answers in
  // between. A part queued again before it runs is drawn once, with the
  // latest data.
  const RENDERS = {
    team: () => renderTeam(),
    result: () => renderResult(),
    fire: () => renderFire(),
    side: () => { if (!$pick.hidden) renderSide(); },
    recruit: () => renderHire(hire.refresh),
    recruitForm: () => renderHire(),
    recruitPlan: () => renderHire(hire.planLanded),
    recruitResult: () => renderHire(hire.renderResult),
    recruitPlaces: () => renderHire(hire.placesLanded),
    picker: () => renderPicker(),
    assignments: () => { assignments?.refresh(); assignments?.run({ auto: true }); },
  };
  const renderQueue = new Set();
  let rendering = false;
  async function renderAfter(parts) {
    for (const part of parts) renderQueue.add(part);
    if (rendering) return;
    rendering = true;
    try {
      while (renderQueue.size) {
        await nextTask();
        const [part] = renderQueue;
        renderQueue.delete(part);
        if (team) RENDERS[part]();
      }
    } finally { rendering = false; }
  }

  const utcTime = d => `${Figures.time(d, { timeZone: 'UTC' })} UTC`;
  const VERDICT = { fire: 'Fire', later: 'Fire later', replace: 'Replace', close: 'Close', keep: 'Keep' };
  const capitalised = text => text.charAt(0).toUpperCase() + text.slice(1);

  const $fire = document.getElementById('tr-fire-body');
  // Keep or replace for the selected employee: keeping them against what
  // replacing them is worth, then a line on the whole team.
  function renderFire() {
    if (team && paneHidden('keep')) { stalePanes.add('keep'); return; }
    stalePanes.delete('keep');
    if (!team) { $fire.innerHTML = '<p class="tr-muted">Load your employees above to see who is worth keeping.</p>'; return; }
    if (!market?.ppValue) { $fire.innerHTML = pricesNote(); return; }
    if (taken.size) { $fire.innerHTML = '<p class="tr-warn">You recorded a training choice. Reload from the game before comparing replacements.</p>'; return; }
    const sel = findEmployee(input.pick);
    if (sel?.emp.pendingTraining && canAct(sel.emp, sel.entry)) { $fire.innerHTML = '<p class="tr-warn">Choose the waiting training card, then reload before deciding whether to replace this employee. You\'ve already paid for that training.</p>'; return; }
    const rows = keepRows();
    const r = rows.find(x => x.emp._id === input.pick);
    if (sel && !r && !canAct(sel.emp, sel.entry)) { $fire.innerHTML = idleNote(sel, 'Keep or replace compares them'); return; }
    // Whom a verdict asks anything about: not those the plan leaves in a disabled company, nor before it is carried out.
    const asked = rows.filter(x => !x.once && !benched(x.emp._id));
    const flagged = asked.filter(x => ['fire', 'replace'].includes(keepVerdict(x))), act = flagged.filter(x => !lockOf(x.emp));
    if (!r && rows.pending) { $fire.innerHTML = `<div class="tr-refine" role="status"><span>Working out who is worth keeping…</span>${EmployeeAssignments.busyBar()}</div>`; return; }
    if (!r) { $fire.innerHTML = `<p class="tr-muted">${escapeHtml(actions.keepReasons.get(input.pick) || 'Choose an employee with a complete roster and verified stats.')}</p>`; return; }
    const { emp } = r;
    // The company the verdict counts them in: the plan's, when it counts the plan done.
    const entry = team.companies.find(x => x.company._id === r.place) || r.entry;
    const planned = !actsHere(r), once = onceText(r), bench = benchedWhy(emp._id);
    const v = keepVerdict(r);
    // Told only where it holds them past the day they'd be fired anyway.
    const lock = lockOf(emp), held = lock && !(v === 'later' && lock.until <= r.leave.at) ? lock : null, later = lockFor(r) ? ' later' : '';
    const fireAt = held ? ` <span class="tr-warn">(from ${escapeHtml(utcDay(held.until))}, ${held.contract ? "when their Long contract ends" : 'as they were hired under 12 hours ago'})</span>` : '';
    const name = escapeHtml(emp.name);
    const lose = r.run.energy - r.run.gross;
    const part = (label, x, note = '') => Math.abs(x) < 0.5 && !note ? '' : `<li><span>${label}${note ? ` <em>${escapeHtml(note)}</em>` : ''}</span><strong>${signedPP(x)}</strong></li>`;
    const when = r.leave ? `${utcDay(r.leave.at)}${r.leave.retires ? `, when ${escapeHtml(r.leave.retires)} retires` : ''}` : '';
    const holds = r.harm.length ? escapeHtml(harmText(r)) : '';
    const why = v === 'fire' ? `${name} ${holds && r.keep.value >= 0 ? `earns more than their wage, but holds back ${holds}` : 'costs more than they earn'}. Firing them gains about ${signedPP(-r.stay)} PP even if you hire nobody.`
      : v === 'later' ? `Keep ${name} until ${when}, then fire them. Their work pays until then; after that they cost more than they earn${holds ? `: they hold back ${holds}` : ''}. That gains about ${signedPP(r.leave.value)} PP over firing them now, and ${signedPP(r.leave.value - r.stay)} PP over keeping them until they retire.`
      : v === 'replace' ? `${name} is below the bar for a new hire here: ${rankText(r)}. Recruiting and rerolling until a candidate clears it gains about ${signedPP(r.gain)} PP.`
      : v === 'close' ? `${name} is within one reroll's price of the bar for a new hire here: ${rankText(r)}. Replacing them ${r.gain >= 0 ? 'gains' : 'loses'} about ${signedPP(Math.abs(r.gain))} PP, too little to call.`
      : `${name} clears the bar for a new hire here: ${rankText(r)}.`;
    const notes = [
      ...(mayQuit(emp) ? ['<span class="tr-warn">Unhappy enough to quit.</span>'] : []),
      ...r.keep.warnings.map(note => `<span class="tr-warn">${escapeHtml(note)}</span>`),
      ...r.keep.coverage.map(note => escapeHtml(note)),
      ...(r.keep.unpriced.length ? [`${escapeHtml(r.keep.unpriced.map(traitName).join(', '))} not priced.`] : []),
    ];
    const harmAfter = fireOnly(r) && !(planned && !bench) ? hire.typicalHireHarm(entry, emp) : [];
    const steps = v === 'keep' ? '' : fireOnly(r) ? `<ol class="tr-keep-steps">
        <li>Fire ${name} in the game${fireAt}.</li>
        <li>Leave the slot empty: a new hire there would lose about ${signedPP(lose)} PP, even rerolling to the bar${harmAfter.length ? `, holding back ${escapeHtml(harmAfter.join(', '))} too` : ''}.</li>
      </ol>` : `<ol class="tr-keep-steps">
        <li>${v === 'later' ? `Keep ${name} until ${when}, then fire them` : `Fire ${name}`} in the game${fireAt}. A full company can't hire, so the slot has to be free first.</li>
        <li><button type="button" class="tr-link" data-reload>Reload</button>. ${companyLinkHtml(entry.company)} then shows a free slot.</li>
        <li>Recruit there (10 energy for a hand of 3; hiring from it is free) and type the candidates into <button type="button" class="tr-link" data-go-tab="hire" data-go-company="${entry.company._id}">Hire</button>. Reroll all until one clears the bar: ${escapeHtml(runText(r.run).replace(/^Recruit and /, ''))}.</li>
      </ol>`;
    const m = plannedMove(emp._id), to = m && team.companies.find(x => x.company._id === m.to);
    const compare = `<button type="button" class="tr-link" data-go-tab="assignments" data-go-emp="${emp._id}">`;
    const move = v === 'keep' ? ''
      : plan?.running ? `<p class="tr-calc-sub">The planner is still checking whether moving ${name} beats replacing them.</p>`
      : bench ? ''
      : once ? `<p class="tr-keep-move"><strong>Follow the plan first.</strong> ${name} doesn't work now; the plan ${r.once.opens ? `enables ${companyLinkHtml(entry.company)}` : `moves them to ${companyLinkHtml(entry.company)}`}. ${compare}See the plan</button></p>`
      : m && planned ? `<p class="tr-keep-move"><strong>Move them first.</strong> The plan moves ${name} to ${companyLinkHtml(entry.company)}, and this verdict counts them there already. ${compare}See the move</button></p>`
      : m ? `<p class="tr-keep-move"><strong>Move them first.</strong> The planner would move ${name}${to ? ` to ${companyLinkHtml(to.company)}` : ''}. Moving is free and changes this verdict, so check again after the move. ${compare}See the move</button></p>`
      : plan ? `<p class="tr-calc-sub">The planner found no better company for ${name}.</p>`
      : `<p class="tr-calc-sub">${compare}Compare assignments</button> to see whether moving ${name} beats replacing them.</p>`;
    const prefs = v === 'keep' || fireOnly(r) || planned && !bench ? '' : hire.prefsHtml(hire.hirePrefs(entry, emp), 'When you hire their replacement, look for');
    const team_ = act.length
      ? `${plural(act.length, 'employee')} marked Fire or Replace.${act[0] !== r ? ` Most worth ${fireOnly(act[0]) ? 'firing' : 'replacing'}: <button type="button" class="tr-link" data-go-tab="keep" data-go-emp="${act[0].emp._id}">${escapeHtml(act[0].emp.name)}</button> (${escapeHtml(keepWhy(act[0]))}).` : ''}`
      : flagged.length ? `Nobody you can fire or replace yet: ${flagged.map(x => `${escapeHtml(x.emp.name)} from ${escapeHtml(utcDay(lockOf(x.emp).until))}`).join(', ')}.`
      : asked.length ? `Nobody needs replacing. The closest is ${asked[0] === r ? 'this employee' : `<button type="button" class="tr-link" data-go-tab="keep" data-go-emp="${asked[0].emp._id}">${escapeHtml(asked[0].emp.name)}</button>`}: ${rankText(asked[0])}.`
      : '';
    const counts = bench ? '' : countedText(countedNames(emp._id), emp.name);
    const verdict = `<div class="tr-verdict tr-keep-${v}"><span class="tr-verdict-take">${VERDICT[v]}${v === 'close' ? ' call' : later}${once ? ` ${escapeHtml(once)}` : ''}</span><small>${why}</small>
        ${held ? `<small class="tr-warn">${escapeHtml(lockText(held))}</small>` : ''}</div>`;
    // Someone the plan leaves in a disabled company: nothing to do, with today's verdict folded under it.
    const off = bench && escapeHtml(nameOf(bench === 'plan' ? m?.to : entry.company._id));
    const head = !bench ? verdict : `<div class="tr-verdict muted"><span class="tr-verdict-take">Nothing to do</span>
        <small>${bench === 'plan' ? `The plan moves ${name} into ${off}, which ${closes(m?.to) ? 'it disables' : 'is disabled'}` : `The plan disables ${off}`}, so they won't work there and cost nothing.</small></div>`;
    const folded = body => !bench ? body : `<details class="tr-keep-if"><summary>${bench === 'plan' ? `If ${name} stays in ${escapeHtml(nameOf(entry.company._id))}` : `If you keep ${off} on`}: ${VERDICT[v]}${later}</summary>${verdict}${body}</details>`;
    $fire.innerHTML = `
      ${help('How this is worked out', `<p><strong>Keeping</strong> counts what the employee will still earn you before retirement: their work after wages, the toolboxes they find, their traits, their trainings left, and what their traits do for coworkers. ${toolboxHelp()}</p><p><strong>Replacing</strong> counts Recruit in this company (10 energy for a hand of 3, and hiring from it is free), then Reroll all until a candidate clears the bar, as Hire advises: the candidate you'd likely hire, less the energy, each 10 priced at what it would earn otherwise, and less the days the slot stands empty when the rerolls go on past today (cheaper than giving up trainings when your spare energy runs out). Firing costs nothing else. The replacement is valued in this company; once you type the real hand, Hire also checks moving them to another company or swapping them into one.</p><p>Both sides allow for how long each person holds the slot, at what a slot earns rerolling to the bar. Someone who retires sooner frees it sooner for the next hire, so a long career is only worth what it earns above that. So with rerolls priced at today's value of energy a new hire comes to about 0 over the slot's earnings, and less once rerolls cost more, as the day's energy runs out; keeping someone gains what they earn above the slot's earnings.</p><p><strong>Replace</strong>: they're below the bar for a new hire here by more than one reroll's price (what its 10 energy would earn otherwise). <strong>Close</strong>: within one reroll's price of the bar, either side. <strong>Fire</strong>: they cost more than they earn. <strong>Fire later</strong>: they earn more than they cost until a set day, often when a coworker retires, and less after it, so firing them that day beats both firing them now and keeping them. Someone on a Long contract, or hired under 12 hours ago, can't be fired yet: they are marked <strong>Fire later</strong> or <strong>Replace later</strong>, and the Planner leaves them out until they can be.</p>`)}
      ${rows.pending ? `<div class="tr-refine" role="status"><span>Updating for your latest change…</span>${EmployeeAssignments.busyBar()}</div>`
        : '<div class="tr-refine is-done" role="status"><span>Up to date.</span><div class="tr-refine-bar" aria-hidden="true"></div></div>'}
      ${awayNote(emp)}
      ${counts ? `<p class="tr-calc-sub">${escapeHtml(counts)}</p>` : ''}
      ${head}
      ${folded(`<div class="tr-keep-cols">
        <section><h4>Keeping ${name}</h4><ul class="tr-cand-parts">
          ${part('Work until retirement', r.keep.output, 'after wages, with their traits')}
          ${part('Trainings left', r.keep.potential, r.left ? `${r.left} left` : 'none left')}
          ${part('Effect on coworkers', -r.leaving, holds && r.leaving > 0 ? `they hold back ${harmText(r)}` : 'lost if they go: changes to the remaining roster')}
          ${part('Less what the slot earns anyway', -r.held, `over their ${plural(r.days, 'working day')}`)}
          <li class="tr-keep-sum"><span>Gain from keeping</span><strong>${signedPP(r.surplus)} PP</strong></li>
          ${r.leave ? `<li class="tr-keep-sum"><span>Gain from keeping them until ${utcDay(r.leave.at)} only</span><strong>${signedPP(r.leave.surplus)} PP</strong></li>` : ''}</ul></section>
        <section><h4>Replacing ${name}</h4><ul class="tr-cand-parts">
          <li><span>A new hire, rerolled to the bar <em>${r.slots} candidates a hand</em></span><strong>${signedPP(r.run.gross)}</strong></li>
          ${part('Less what the slot earns anyway', -r.fresh.rate * r.run.days, `over their ${Math.round(r.run.days)} working days`)}
          ${part('Less the energy', -r.run.energy, `${runText(r.run)}, each 10 at what it would earn otherwise`)}
          ${part('Less the days the slot stands empty', -r.fresh.rate * r.run.empty, `${r.run.empty < 0.05 ? 'rarely a day past today' : `${r.run.empty < 0.95 ? `about ${Figures.num(r.run.empty, 1)} of a day` : `about ${plural(Math.round(r.run.empty), 'day')}`} past today on average`}, at what the slot earns`)}
          <li class="tr-keep-sum"><span>Gain from replacing</span><strong>${signedPP(Math.abs(r.run.value) < 0.05 ? 0 : r.run.value)} PP</strong></li></ul></section>
      </div>
      <div class="tr-keep-odds">
        <div class="tr-meter" role="img" aria-label="${name} is better than the best of ${odds(1 - r.chance)} of new hands; the bar is at ${odds(1 - r.cleared)}" style="--bar:${((1 - r.cleared) * 100).toFixed(1)}%"><b></b><i style="left:${((1 - r.chance) * 100).toFixed(1)}%"></i></div>
        <div class="tr-meter-cap"><span>${name}: better than the best of ${odds(1 - r.chance)} of new hands</span>${r.chance <= r.cleared ? '<span class="tr-pos">clears the bar</span>' : `<span>the bar is at ${odds(1 - r.cleared)}</span>`}</div>
        ${notes.length ? `<p>${notes.join(' ')}</p>` : ''}</div>
      ${move}
      ${steps}
      ${prefs}`)}
      ${team_ ? `<p class="tr-calc-sub">${team_}</p>` : ''}
      `;
  }

  // --- Employees: every employee in one table ---
  const EMP_VIEW_STORE = 'tr-employees-view';
  const EMP_SORTS = {
    company: ['By company', () => 0, 1],
    name: ['Name', r => r.emp.name.toLowerCase(), 1],
    profit: ['Profit / day', r => r.profit, -1],
    next: ['Next training value', r => r.next?.value, -1],
    left: ['Trainings left', r => r.left, -1],
    production: ['Production', r => r.prod, -1],
    responsibility: ['Personal morale', r => r.emp.breakdown?.responsibility?.total ?? r.emp.base?.responsibility ?? 0, -1],
    luck: ['Luck', r => r.emp.breakdown?.luck?.total ?? r.emp.base?.luck ?? 0, -1],
    traits: ['Number of traits', r => (r.emp.traits || []).length, -1],
    age: ['Age, youngest first', r => r.emp.age, 1],
    happiness: ['Happiness, lowest first', r => r.happy, 1],
  };
  // A sort's own direction, or the other with `flip`: a second click on its column.
  // Unknown values stay last either way.
  const empSorter = (key, flip) => {
    const [, value, first] = EMP_SORTS[key], dir = flip ? -first : first;
    return (a, b) => {
      const x = value(a), y = value(b);
      if (x == null || y == null) return (x == null) - (y == null);
      return dir * (typeof x === 'string' ? x.localeCompare(y) : x - y);
    };
  };
  let empView = { company: '', trait: '', sort: 'company', flip: false };
  try { empView = { ...empView, ...JSON.parse(localStorage.getItem(EMP_VIEW_STORE) || '{}') }; } catch { /* storage blocked */ }
  const saveEmpView = () => { try { localStorage.setItem(EMP_VIEW_STORE, JSON.stringify(empView)); } catch { /* private mode */ } };

  const sentence = code => { const w = words(code); return w[0] + w.slice(1).toLowerCase(); };
  // A happiness contribution's cause, as the game's breakdown names it.
  const HAPPINESS_CAUSE = {
    responsibility: 'Personal morale', incomeTax: 'Employee tax', managerCare: 'Cared for by manager',
    recentlyMoved: 'Moved recently', event: 'Event', storageFull: 'Storage full', unpaid: 'Unpaid',
    regionAttacked: 'Region under attack',
  };
  function happinessCause(c) {
    if (c.revealed === false) return 'Hidden trait';
    if (c.reason === 'trait' && c.code) return traitName(c.code);
    return HAPPINESS_CAUSE[c.reason] || sentence(c.reason || 'other');
  }

  // Happiness from the employee record: the value, what moves it, and
  // what it does to output (1% a point away from 50), and whether they may quit.
  function happinessCell(emp) {
    const hb = emp.happinessBreakdown;
    if (!hb || typeof hb.value !== 'number') return '<span class="tr-muted">—</span>';
    const out = Math.round(hb.value - 50);
    const parts = (hb.contributions || []).map(c => `<li><span>${escapeHtml(happinessCause(c))}${c.until ? ` <em>until ${escapeHtml(utcDay(c.until))}</em>` : ''}</span><strong class="${c.delta < 0 ? 'tr-neg' : 'tr-pos'}">${c.delta > 0 ? '+' : '−'}${fmtNum(Math.abs(c.delta))}</strong></li>`);
    // Loyal halves losses; the game reports what it saved as `mitigated`.
    if (hb.mitigated > 0) parts.push(`<li><span>Loyal <em>half of losses</em></span><strong class="tr-pos">+${fmtNum(hb.mitigated)}</strong></li>`);
    return `<div class="tr-happy${mayQuit(emp) ? ' low' : ''}"><strong>${fmtNum(hb.value)}</strong> <span class="tr-muted">${out >= 0 ? '+' : '−'}${Figures.num(Math.abs(out))}% output</span>
      ${mayQuit(emp) ? '<span class="tr-warn">May quit</span>' : ''}
      ${parts.length ? `<ul class="tr-happy-parts">${parts.join('')}</ul>` : ''}</div>`;
  }
  const fmtNum = v => Figures.num(v, Number.isInteger(v) ? 0 : 1);
  const utcDay = iso => `${Figures.day(iso, { timeZone: 'UTC' })} ${utcTime(iso)}`;

  // Each trait with its effect written out, not only in a tooltip.
  function traitList(emp) {
    const list = (emp.traits || []).map(t => t.revealed === false
      ? '<li class="tr-pol-hidden"><strong>Hidden trait</strong><span>Training reveals it.</span></li>'
      : `<li class="tr-pol-${EC.TRAIT[t.code]?.polarity || 'mixed'}"><strong>${escapeHtml(traitName(t.code) + argText(t))}</strong><span>${escapeHtml(traitDescription(t.code))}</span></li>`);
    return list.length ? `<ul class="tr-trait-list">${list.join('')}</ul>` : '<span class="tr-muted">None</span>';
  }

  // A stat as hired and trained, then the change from traits. `mark` wraps the first.
  const statCell = (emp, k, mark = base => base) => {
    const base = statShown(k, emp.base?.[k] ?? 0), total = statShown(k, emp.breakdown?.[k]?.total ?? emp.base?.[k] ?? 0), diff = total - base;
    return `${mark(base)}${diff ? `<span class="${diff < 0 ? 'tr-neg' : 'tr-pos'}">${diff > 0 ? '+' : '−'}${Math.abs(diff)}</span>` : ''}`;
  };

  function renderEmployees() {
    if (!team) return;
    if (paneHidden('employees')) { stalePanes.add('employees'); return; }
    stalePanes.delete('employees');
    const verdicts = verdictsOf();
    const topTrain = trainTagged();
    const nextOf = new Map(feedRows().filter(r => r.kind === 'train').map(r => [r.emp._id, r]));
    const rows = team.companies.flatMap(entry => entry.employees.map(emp => {
      const p = productFor(entry.company.itemCode);
      return {
        emp, entry, next: nextOf.get(emp._id),
        profit: employeeProfit(emp, entry, p),
        left: Math.max(0, (emp.potentialMax || 0) - (emp.potential || 0)),
        prod: emp.breakdown?.production?.total ?? emp.base?.production ?? 0,
        happy: emp.happinessBreakdown?.value ?? null,
      };
    }));
    const codes = [...new Set(rows.flatMap(r => (r.emp.traits || []).map(t => t.revealed === false ? 'hidden' : t.code)))]
      .sort((a, b) => (a === 'hidden' ? '~' : traitName(a)).localeCompare(b === 'hidden' ? '~' : traitName(b)));
    if (empView.company && !team.companies.some(x => x.company._id === empView.company)) empView.company = '';
    if (empView.trait && !codes.includes(empView.trait)) empView.trait = '';
    if (!EMP_SORTS[empView.sort]) empView.sort = 'company';
    const has = (emp, code) => (emp.traits || []).some(t => code === 'hidden' ? t.revealed === false : t.code === code && t.revealed !== false);
    const shown = rows.filter(r => (!empView.company || r.entry.company._id === empView.company) && (!empView.trait || has(r.emp, empView.trait)))
      .sort(empSorter(empView.sort, empView.flip));
    const select = (key, label, options) => `<label class="tr-field"><span>${label}</span><select data-emp-view="${key}">${options.map(([v, t]) =>
      `<option value="${escapeHtml(v)}"${v === empView[key] ? ' selected' : ''}>${escapeHtml(t)}</option>`).join('')}</select></label>`;
    const body = shown.map(({ emp, entry, next, profit, left }) => {
      const toRetire = EC.workingDays(emp);
      const status = pendingHand(emp) ? 'hand waiting' : doneToday(emp) ? 'trained today' : '';
      return `<tr style="--co:${companyColour(entry.company)}">
        <td data-label="Employee"><strong>${employeeLink(emp)}</strong><small>${companyLinkHtml(entry.company)}</small>
          <span class="tr-badges">${flagsOf(emp, entry, verdicts, topTrain)}</span></td>
        <td data-label="Age" class="num">${emp.age}<small>${toRetire > 0 ? `${plural(toRetire, 'day')} left` : 'retiring'}</small></td>
        <td data-label="Prod" class="num">${statCell(emp, 'production')}</td>
        <td data-label="Personal morale" class="num">${statCell(emp, 'responsibility')}</td>
        <td data-label="Luck" class="num">${statCell(emp, 'luck')}</td>
        <td data-label="Trainings"><span class="tr-emp-pips" title="${emp.potential || 0} used of ${emp.potentialMax || 0}">${Array.from({ length: emp.potentialMax || 0 }, (_, k) => `<i${k < (emp.potential || 0) ? ' class="used"' : ''}></i>`).join('')}</span>
          <small>${emp.potential || 0} used, ${left} left${status ? ` · ${status}` : ''}</small></td>
        <td data-label="Next training" class="num">${next ? `≈ ${signedPP(next.value)} PP` : '<span class="tr-muted">—</span>'}</td>
        <td data-label="Traits" class="tr-emps-traits">${traitList(emp)}</td>
        <td data-label="Happiness" class="tr-emps-happy">${happinessCell(emp)}</td>
        <td data-label="Profit / day" class="num${profit != null && profit < 0 ? ' tr-neg' : ''}">${dailyProfitFmt(profit)}</td>
        <td data-label="Open" class="tr-emps-open">${[['train', 'Train'], ['keep', 'Keep or replace']].map(([tab, text]) =>
          `<button type="button" class="tr-use" data-go-tab="${tab}" data-go-emp="${emp._id}" aria-label="${escapeHtml(`${text}: ${emp.name}`)}">${text}</button>`).join('')}</td>
      </tr>`;
    }).join('');
    $roster.innerHTML = `<div class="tr-emps-filters">
        ${select('company', 'Company', [['', `All ${team.companies.length} companies`], ...team.companies.map(x => [x.company._id, companyLabel(x.company)])])}
        ${select('trait', 'Trait', [['', 'Any trait'], ...codes.map(c => [c, c === 'hidden' ? 'Hidden trait' : traitName(c)])])}
        ${select('sort', 'Sort', Object.entries(EMP_SORTS).map(([k, [t]]) => [k, t]))}
        <span class="tr-muted" role="status">${plural(shown.length, 'employee')} shown</span>
      </div>
      <div class="tr-emps-wrap"><table class="tr-emps">
        <thead><tr>${[['name', 'Employee'], ['age', 'Age', 1], ['production', 'Prod', 1], ['responsibility', 'Personal morale', 1], ['luck', 'Luck', 1], ['left', 'Trainings'],
          ['next', 'Next training', 1], ['traits', 'Traits'], ['happiness', 'Happiness'], ['profit', 'Profit / day', 1]].map(([key, label, num]) => {
            const on = empView.sort === key, dir = EMP_SORTS[key][2] * (empView.flip ? -1 : 1);
            return `<th scope="col"${num ? ' class="num"' : ''} aria-sort="${on ? (dir > 0 ? 'ascending' : 'descending') : 'none'}"><button type="button" class="tr-emps-sort" data-emp-sort="${key}">${label}${on ? `<span aria-hidden="true">${dir > 0 ? '▲' : '▼'}</span>` : ''}</button></th>`;
          }).join('')}<th scope="col"><span class="tr-muted">Open</span></th></tr></thead>
        <tbody>${body || '<tr><td colspan="11" class="tr-muted">No employees match.</td></tr>'}</tbody></table></div>`;
  }

  const dailyProfitFmt = hourly => `${moneyFmt(hourly == null ? null : hourly * 24)}/day`;
  const moneyFmt = v => v == null ? '—' : (v < 0 ? '−' : '') + Figures.num(Math.abs(v), 3);

  const tile = (label, value, sub = '', id = '', tone = '') => `<div class="tr-tile"${id ? ` id="${id}"` : ''}><span>${label}</span><strong${tone ? ` class="${tone}"` : ''}>${value}</strong>${sub ? `<em>${sub}</em>` : ''}</div>`;
  // Money a day in the game's currency, signed and coloured: green coming in, red going out.
  const perDay = v => `${v < 0 ? '−' : '+'}₿${Figures.num(Math.abs(v), 3)}/day`;
  const tone = v => v < 0 ? 'tr-neg' : 'tr-pos';

  // --- Products: switch a company to another good ---
  // Verdicts from the planner's joint search; see js/employee-products.js.
  function renderProducts() {
    if (!team) return;
    const $body = document.getElementById('tr-products-body');
    if (paneHidden('products')) { stalePanes.add('products'); return; }
    // While the planner runs again, its last finished plan for this team
    // and prices stays up, dimmed, so the tab doesn't empty and refill.
    const shown = shownPlan();
    stalePanes.delete('products');
    const heading = `<div class="tr-section-heading"><h3 class="tr-pane-title">Products</h3>${help('How a switch is judged', `<p>A company can switch to any other good for ${market?.changeItemCost ?? 5} concrete. The planner compares every good for every company, each with the moves, swaps and tool changes that go with re-tooling it, using the full employee model: saved specialisation per good, Specialist, Craftsman and Laborer, tools, coworkers, wages and retirement. The company's engine makes the new good too, so it counts on each good, and can make a switch pay that costs your employees a little. The planner can switch a company again if a better good turns up once others have moved.</p><p><strong>Win at both prices:</strong> the planner recommends a switch only if the plan still gains at the worse of today's margin (recent trades) and the game's slower average, after the planner's minimum gain. <strong>Spike: hold</strong> means a good pays at today's prices only, and its margin is far above the game's average, so it may soon drop.</p><p><strong>Gain / day</strong> is the switch's extra profit over the plan's horizon, net of the concrete, with today's prices first and the game's below. A move or swap that would pay on its own keeps its own gain, so the switch has to pay on top of it, at both prices. <strong>Payback</strong> is the concrete over the gain a day at the worse price. <strong>Break-even</strong> is the share of the old good's margin per PP the new good must keep for the switch to pay.</p><p>The planner measures each switch's gain when it takes the switch, after the moves it took before. Later moves can change a company's figures, so the step values on the plan report can split the same gain differently.</p><p><strong>What a switch loses:</strong> the game saves specialisation per good and it never decays, so employees resume the new good's saved days and regain 1% a day (2% with Quick Study). Tools stay equipped. Specialist only works on their own good. The planner changes nothing in the game.</p>`)}</div>`;
    const searching = !!planRunning();
    const busy = text => `<div class="tr-refine" role="status"><span>${text}</span>${EmployeeAssignments.busyBar()}</div>`;
    if (!market || !shown) { $body.innerHTML = `${heading}${searching ? busy('The planner is comparing products with employee moves…') : '<p class="tr-muted">Loading prices and the plan…</p>'}`; return; }
    if (!shown.products) { $body.innerHTML = `${heading}<p class="tr-warn">Concrete has no recent price, so the planner couldn't cost or compare product switches. <button type="button" class="tr-link" data-reload>Retry</button></p>`; return; }
    const list = EmployeeProducts.rows(team.companies.map(x => ({ id: x.company._id, product: x.company.itemCode, disabled: !!x.company.disabledAt })), shown, market);
    const entry = id => team.companies.find(x => x.company._id === id);
    const emps = new Map(team.companies.flatMap(x => x.employees.map(e => [e._id, { name: e.name, company: x.company._id }])));
    const today = id => {
      const hourly = companyProfit(entry(id));
      return hourly == null ? null : hourly * 24;
    };
    const out = EmployeeProducts.render(list, shown, {
      esc: escapeHtml, productIcon, productName, perDay, tile, money: v => `₿${Figures.num(v, 3)}`, margin: v => `₿${Figures.num(v, 4)}`,
      company: id => companyLink(entry(id).company), companyName: id => entry(id) ? companyName(entry(id).company) : 'another company',
      colour: id => companyColour(entry(id).company), employee: id => emps.get(id) || null, today,
    });
    const stale = shown !== currentPlan();
    $body.innerHTML = `${heading}${stale ? busy(searching ? 'The planner is comparing products again. The last results stay below until it finishes.' : 'Waiting to compare again. The last results stay below until it does.') : ''}
      <div${stale ? ' class="tr-products-stale"' : ''}>${out}${shown.cancelled ? '<p class="tr-warn">The search was cut short, so a finished one may find more.</p>' : ''}</div>`;
  }

  // --- Managers ---
  // Price each company at recent trade margins, with the game's prices for comparison.
  function managerRows() {
    const rows = team.companies.map(entry => {
      const { company, manager: contract, productionPerPoint } = entry;
      const known = contract !== undefined && productionPerPoint != null;
      // Nothing to change for a company the plan disables: nobody works there, so a manager adds and costs nothing.
      const closing = closes(company._id);
      const args = { productionPerPoint, contract, enabled: !company.disabledAt, levels: market?.managementLevels || undefined };
      const price = margin => known && margin != null ? ManagerCore.companyValue({ ...args, marginPerPP: margin }) : null;
      const row = price(productFor(company.itemCode)?.perPP);
      const band = market?.managerRates;
      const advice = contract === null && row && !closing ? ManagerCore.hireAdvice({ breakEvenRate: row.breakEvenRate, band }) : null;
      const offer = contract === null && row && !closing && entry.managerOffer
        ? ManagerCore.offerCheck({ offer: entry.managerOffer, breakEvenRate: row.breakEvenRate, band, levels: args.levels }) : null;
      const action = contract && row && !closing ? ManagerCore.managerAdvice({ row, contract, band }) : null;
      return { entry, contract, row, advice, offer, action, move: null, afterMove: null, game: price(market?.gameMargin?.[company.itemCode]) };
    });
    placeManagers(rows);
    return rows;
  }
  // Moves and swaps between your companies (ManagerCore.placementAdvice).
  // A move wins over a replace or fire when it gains
  // at least as much; a cut still applies alongside it.
  const SUPERSEDED = ['replace', 'fire'];
  function placeManagers(rows) {
    const placeable = rows.filter(r => r.row && !r.contract?.isInactive && !closes(r.entry.company._id));
    const companies = placeable.map(r => ({ id: r.entry.company._id, breakEvenRate: r.row.breakEvenRate }));
    const managers = placeable.filter(r => r.contract).map(r => ({ id: r.contract.user, points: r.row.points, rate: r.contract.rateManagement, company: r.entry.company._id }));
    const byManager = new Map(rows.filter(r => r.contract).map(r => [r.contract.user, r]));
    for (const group of ManagerCore.placementAdvice({ managers, companies })) {
      if (!group.worth) continue;
      const members = group.managers.map(id => byManager.get(id));
      const instead = members.reduce((a, r) => a + (SUPERSEDED.includes(r.action?.verdict) ? r.action[r.action.verdict].gain : 0), 0);
      if (group.gain >= instead) for (const r of members) r.move = group;
    }
    // A company a move leaves empty gets hiring advice, as a vacancy would.
    const filled = new Set(rows.flatMap(r => r.move ? Object.values(r.move.to) : []));
    for (const r of rows) {
      if (r.move && !filled.has(r.entry.company._id)) r.afterMove = ManagerCore.hireAdvice({ breakEvenRate: r.row.breakEvenRate, band: market?.managerRates });
    }
  }
  // Changes that still stand: a superseded verdict gives way to the move.
  const ownChange = r => ['cut', 'replace', 'fire'].includes(r.action?.verdict) && !(r.move && SUPERSEDED.includes(r.action.verdict));
  const rateFmt = v => `₿${Figures.num(v, 4)}`;
  // A rate to type into the offer form: every decimal it has, 4 at least.
  const rateExact = v => `₿${Figures.num(v, 4, 6)}`;

  const HIRE_BADGE = {
    hire: '<span class="tr-badge tr-badge-train" title="Break-even is above the top offer: post at the top and it fills first">Hire</span>',
    slow: '<span class="tr-badge tr-badge-close" title="Only a rate under the top offer pays here, so offers above yours fill first">Hire, slow fill</span>',
    lose: '<span class="tr-badge tr-badge-fire" title="Break-even is under the lowest rate the market allows">Would lose money</span>',
    idle: '<span class="tr-badge tr-badge-fire" title="Your employees produce nothing right now, so a manager would add nothing">Would add nothing</span>',
  };
  const OFFER_BADGE = {
    loses: '<span class="tr-badge tr-badge-fire" title="Its rate is at or above break-even, so whoever takes it loses you money">Offer loses money</span>',
    unfillable: '<span class="tr-badge tr-badge-fire" title="Its rate is under the market band, so it won\'t fill">Offer won\'t fill</span>',
    slow: '<span class="tr-badge tr-badge-close" title="Offers at a higher rate are listed first">Offer under top</span>',
    ok: '',
  };
  // A vacant company: the open offer if there is one, else hiring advice.
  function vacancyNote({ advice, offer }) {
    if (offer) {
      const low = offer.lowMin ? `<span class="tr-badge tr-badge-close" title="A manager with fewer points can take it first, and earns you less">Low minimum</span>` : '';
      return `<small>Offer open: ${rateExact(offer.rate)}, min ${plural(offer.minPoints, 'point')}${offer.citizenship ? citizensOnly(offer.citizenship) : ''}</small><span class="tr-badges">${OFFER_BADGE[offer.status]}${low}</span>`;
    }
    if (!advice) return '';
    if (advice.rate != null && !advice.worth) return `<span class="tr-badges">${SMALL_BADGE}</span>`;
    return `<span class="tr-badges">${HIRE_BADGE[advice.verdict]}</span>${advice.rate != null
      ? `<small>Post ${rateExact(advice.rate)}, min ${plural(advice.minPoints, 'point')}</small>` : ''}`;
  }
  const SMALL_BADGE = `<span class="tr-badge" title="It would earn under ₿${Figures.num(ManagerCore.CHURN.minGain)}/day once prices move ${ManagerCore.CHURN.priceU * 100}%">Not worth posting</span>`;

  // A hired manager: what to change, if anything clears the floor.
  const after = at => at ? ` from ${escapeHtml(utcDay(at))}` : '';
  function actionNote(r) {
    const { action, move } = r;
    if (!action) return '';
    const moved = move ? moveNote(move) + afterMoveNote(r) : '';
    if (move && SUPERSEDED.includes(action.verdict)) return moved;
    return moved + verdictNote(r);
  }
  // A move or swap, in the game's words, with the whole group's gain.
  const managerName = id => escapeHtml(team.companies.find(x => x.manager?.user === id)?.managerUser?.username || 'Unknown');
  function moveNote(group) {
    const text = group.steps.map(s => s.action === 'swap' ? `Swap ${managerName(s.a)} and ${managerName(s.b)}` : `Move ${managerName(s.manager)} to ${escapeHtml(nameOf(s.to))}`);
    const swap = group.steps.every(s => s.action === 'swap');
    return `<span class="tr-badges"><span class="tr-badge tr-badge-train" title="Each keeps their own pay. A move works during the 24 h lock, and anyone moved can resign straight afterwards">${swap ? 'Swap' : 'Move'}</span></span>
      <small>${text.join(', then ')}: ${perDay(group.gain)}</small>`;
  }
  // What to do with the company the move leaves empty.
  function afterMoveNote({ afterMove: a }) {
    if (!a) return '';
    if (a.rate != null && a.worth) return `<small>Then post ${rateExact(a.rate)}, min ${plural(a.minPoints, 'point')} here: ${perDay(a.profitMin)}</small>`;
    return `<small>Then leave it empty, because ${a.verdict === 'lose' ? 'a hire here would lose money' : a.verdict === 'idle' ? 'a manager would add nothing' : 'a hire here would earn too little to be worth posting'}</small>`;
  }
  function verdictNote({ action, row }) {
    const { verdict, cut, replace, fire } = action;
    if (verdict === 'cut') return `<span class="tr-badges"><span class="tr-badge tr-badge-close" title="Change the rate in the game. The manager has to accept, and may quit instead">Cut pay</span></span>
      <small>Ask ${rateExact(cut.rate)}: ${perDay(cut.gain)}. They may refuse or quit.</small>`;
    if (verdict === 'replace') return `<span class="tr-badges"><span class="tr-badge tr-badge-replace" title="A market hire at ${plural(replace.minPoints, 'point')} earns ${perDay(replace.profit)}, against ${perDay(row.profitDay)} now. Assumes the slot sits empty about ${replace.gapHours} h while the offer fills">Replace</span></span>
      <small>Post ${rateExact(replace.rate)}, min ${plural(replace.minPoints, 'point')}${after(replace.availableAt)}: ${perDay(replace.gain)}, ~${replace.gapHours} h empty</small>`;
    if (verdict === 'fire') return `<span class="tr-badges"><span class="tr-badge tr-badge-fire" title="No rate the market allows makes a manager pay here">Fire</span></span><small>Saves ${perDay(fire.gain).slice(1)}${after(fire.availableAt)}</small>`;
    return '';
  }

  // --- A company's manager, drawn ---
  const managerFace = (user, name) => user ? avatarHtml('trq-face', name, user.avatarUrl) : '<span class="trq-face is-empty" aria-hidden="true"></span>';
  // What a point of Management may be paid here: green up to break-even, red
  // past it, thick over the rates the market allows, with the rate paid or to post.
  function payGauge(breakEven, rate, label) {
    const band = market?.managerRates;
    if (!band || !(breakEven > 0)) return '';
    const top = Math.max(band.max, rate ?? 0), all = [band.min, top, breakEven, rate ?? breakEven];
    const low = Math.min(...all), high = Math.max(...all), pad = (high - low) * .08 || 1e-4;
    const at = v => (100 * (v - low + pad) / (high - low + 2 * pad)).toFixed(2);
    const says = `${rate == null ? '' : `${label} ${rateExact(rate)}. `}Break-even ${rateFmt(breakEven)}. The market allows ${rateFmt(band.min)} to ${rateFmt(band.max)} a point an hour.`;
    const mark = (cls, v, text) => `<span class="trq-gauge-mark ${cls}" style="--at:${at(v)}%"><b>${text}</b></span>`;
    return `<div class="trq-gauge" role="img" aria-label="${says}" title="${says}">
      ${rate == null ? '' : mark('is-rate', rate, `${label} ${rateFmt(rate)}`)}
      <div class="trq-gauge-track" style="--even:${at(breakEven)}%;--from:${at(band.min)}%;--to:${at(top)}%"><i></i><i></i>${rate == null ? '' : `<i class="${rate >= breakEven ? 'is-over' : ''}" style="left:${at(rate)}%"></i>`}</div>
      ${mark('is-even', breakEven, `Break-even ${rateFmt(breakEven)}`)}</div>`;
  }
  // One thing to do: a badge, what it is about, what it earns, and small print.
  const deed = (badge, what, gain, note = '') => `<div class="trq-deed">${badge}<span class="trq-deed-what">${what}</span>
    ${gain == null ? '' : `<b class="${tone(gain)}">${perDay(gain)}</b>`}${note ? `<small>${note}</small>` : ''}</div>`;
  const deedBadge = (cls, text, title) => `<span class="tr-badge ${cls}" title="${title}">${text}</span>`;
  const companyTile = company => `<span class="trq-tile" style="--tier:${companyColour(company)}">${productIcon(company.itemCode)}</span>`;
  function managerDeeds(r) {
    const { action, move, afterMove, row } = r, out = [];
    const personOf = id => { const user = team.companies.find(x => x.manager?.user === id)?.managerUser; return `<span class="trq-chip">${managerFace(user || {}, user?.username || 'Unknown')}${managerName(id)}</span>`; };
    if (move) {
      const title = 'Each keeps their own pay. A move works during the 24 h lock, and anyone moved can resign straight afterwards';
      const steps = move.steps.map(s => s.action === 'swap' ? `${personOf(s.a)}<i class="trq-way" role="img" aria-label="with">⇄</i>${personOf(s.b)}`
        : `${personOf(s.manager)}<i class="trq-way" role="img" aria-label="to">→</i><span class="trq-chip">${companyTile(team.companies.find(x => x.company._id === s.to).company)}${escapeHtml(nameOf(s.to))}</span>`);
      out.push(...steps.map((step, i) => deed(deedBadge('tr-badge-train', move.steps[i].action === 'swap' ? 'Swap' : 'Move', title), step, i ? null : move.gain)));
    }
    if (afterMove) {
      const a = afterMove, post = a.rate != null && a.worth;
      out.push(deed(post ? HIRE_BADGE[a.verdict] : a.rate != null ? SMALL_BADGE : HIRE_BADGE[a.verdict],
        `<span class="trq-chip">${managerFace()}${post ? `Then post ${rateExact(a.rate)}, min ${plural(a.minPoints, 'point')}` : 'Then leave it empty'}</span>`, post ? a.profitMin : null));
    }
    if (!ownChange(r)) return out.join('');
    const { cut, replace, fire } = action;
    if (action.verdict === 'cut') out.push(deed(deedBadge('tr-badge-close', 'Cut pay', 'Change the rate in the game. The manager has to accept, and may quit instead'),
      `${rateFmt(row.rate)}<i class="trq-way" role="img" aria-label="to">→</i>${rateExact(cut.rate)}`, cut.gain, 'They may refuse or quit'));
    if (action.verdict === 'replace') out.push(deed(deedBadge('tr-badge-replace', 'Replace', `A market hire at ${plural(replace.minPoints, 'point')} earns ${perDay(replace.profit)}, against ${perDay(row.profitDay)} now`),
      `Post ${rateExact(replace.rate)}, min ${plural(replace.minPoints, 'point')}`, replace.gain, `${replace.availableAt ? `From ${escapeHtml(utcDay(replace.availableAt))} · ` : ''}about ${replace.gapHours} h empty`));
    if (action.verdict === 'fire') out.push(deed(deedBadge('tr-badge-fire', 'Fire', 'No rate the market allows makes a manager pay here'),
      'Leave the slot empty', fire.gain, fire.availableAt ? `From ${escapeHtml(utcDay(fire.availableAt))}` : ''));
    return out.join('');
  }
  // `r`: the company's of managerRows.
  function managerCard(r) {
    const { entry, contract, row, advice, offer } = r;
    if (contract === undefined) return '<p class="tr-warn">Manager unavailable.</p>';
    if (contract) {
      const name = entry.managerUser?.username || 'Unknown';
      const points = row?.points ?? ManagerCore.pointsFromLevel(contract.managementLevel, market?.managementLevels || undefined);
      return `<div class="trq-manager">${managerFace(entry.managerUser || {}, name)}
          <div><a class="trq-name" href="${GAME_BASE}/user/${encodeURIComponent(contract.user)}" target="_blank" rel="noopener">${escapeHtml(name)}</a>
            <span class="trq-metrics"><span title="Production bonus">${gameIcon('production')}+${Figures.num(contract.productionBonusPercent)}%</span><small>${plural(points, 'point')}</small></span>
            <span class="tr-badges">${managerFlags(r)}</span></div>
          ${row ? `<div class="trq-figure"><b class="${tone(row.profitDay)}">${perDay(row.profitDay)}</b><small>after pay</small></div>` : ''}</div>
        ${row ? payGauge(row.breakEvenRate, row.rate, 'Pay') : ''}${market ? managerDeeds(r) : ''}`;
    }
    const post = offer || (advice?.rate != null && advice.worth ? advice : null);
    const badges = offer ? OFFER_BADGE[offer.status] + (offer.lowMin ? '<span class="tr-badge tr-badge-close" title="A manager with fewer points can take it first, and earns you less">Low minimum</span>' : '')
      : advice ? advice.rate != null && !advice.worth ? SMALL_BADGE : HIRE_BADGE[advice.verdict] : '';
    return `<div class="trq-manager">${managerFace()}
        <div><span class="trq-name tr-muted">No manager</span>
          ${post ? `<small>${offer ? 'Offer open' : 'Post'} ${rateExact(post.rate)}, min ${plural(post.minPoints, 'point')}${offer?.citizenship ? citizensOnly(offer.citizenship) : ''}</small>` : ''}
          <span class="tr-badges">${badges}</span></div>
        ${post?.profitMin != null ? `<div class="trq-figure"><b class="${tone(post.profitMin)}">${perDay(post.profitMin)}</b><small>at ${plural(post.minPoints, 'point')}</small></div>` : ''}</div>
      ${row ? payGauge(row.breakEvenRate, post?.rate, offer ? 'Offer' : 'Post') : ''}`;
  }

  function managerFlags({ contract, row }) {
    if (!contract) return '';
    const locked = Date.parse(contract.lockedUntil) > Date.now();
    return [
      row?.profitDay < 0 ? '<span class="tr-badge tr-badge-fire">Loses money</span>' : '',
      contract.isInactive ? '<span class="tr-badge tr-badge-replace" title="Offline 3 days or more: no bonus and no pay until they log in">Inactive</span>' : '',
      contract.unpaidHours > 0 ? `<span class="tr-badge tr-badge-close" title="Hours of pay not yet paid">${contract.unpaidHours} h unpaid</span>` : '',
      contract.hasPendingRateReduction ? '<span class="tr-badge tr-badge-close" title="Waiting for the manager to accept or reject">Pay cut pending</span>' : '',
      locked ? `<span class="tr-badge" title="Can't be fired before then">Locked to ${escapeHtml(utcDay(contract.lockedUntil))}</span>` : '',
    ].join('');
  }

  function renderManagers() {
    if (!team) return;
    if (paneHidden('managers')) { stalePanes.add('managers'); return; }
    stalePanes.delete('managers');
    const rows = managerRows();
    const $body = document.getElementById('tr-managers-body');
    if (!market) { $body.innerHTML = '<p class="tr-muted">Loading prices…</p>'; return; }
    const hired = rows.filter(r => r.contract);
    const sum = (key, view = 'row') => hired.reduce((a, r) => a + (r[view]?.[key] || 0), 0);
    const unpriced = rows.filter(r => r.entry.productionPerPoint == null || r.contract === undefined);
    const band = market.managerRates;
    const dash = '<span class="tr-muted">—</span>';
    const body = rows.map(r => {
      const { entry, contract, row, game, offer } = r;
      const vacancy = offer || r.advice;
      const who = contract === undefined ? '<span class="tr-muted">Couldn\'t load</span>'
        : !contract && entry.company.disabledAt ? '<span class="tr-muted">No manager</span><small>Disabled, so a manager would add nothing</small>'
        : !contract ? `<span class="tr-muted">No manager</span>${vacancyNote(r)}`
          : `<strong>${escapeHtml(entry.managerUser?.username || 'Unknown')}</strong><small>${row?.points ?? ManagerCore.pointsFromLevel(contract.managementLevel, market.managementLevels || undefined)} points · +${Figures.num(contract.productionBonusPercent)}%</small>${actionNote(r)}`;
      const money = (v, cls = '') => row && contract ? `<span class="${cls}">${perDay(v)}</span>` : dash;
      return `<tr style="--co:${companyColour(entry.company)}">
        <td data-label="Company"><strong>${companyLink(entry.company)}</strong><small>${productIcon(entry.company.itemCode)} ${escapeHtml(productName(entry.company.itemCode || '?'))}${entry.company.disabledAt ? ' · disabled' : ''}</small>${planTag(entry.company)}</td>
        <td data-label="Manager">${who}<span class="tr-badges">${managerFlags(r)}</span></td>
        <td data-label="Rate / point" class="num">${contract ? `<span title="${rateExact(contract.rateManagement)} per point per hour">${rateFmt(contract.rateManagement)}</span>`
          : vacancy?.rate != null ? `<span class="tr-muted" title="${offer ? 'The open offer\'s rate' : 'Suggested rate'}">${rateExact(vacancy.rate)}</span>` : dash}</td>
        <td data-label="Value / day" class="num">${money(row?.valueDay)}</td>
        <td data-label="Pay / day" class="num">${money(-row?.costDay, row?.costDay ? 'tr-neg' : '')}</td>
        <td data-label="Profit / day" class="num">${vacancy?.profitMin != null
          ? `<span class="${tone(vacancy.profitMin)}" title="If a manager with ${plural(vacancy.minPoints, 'point')} takes it">${perDay(vacancy.profitMin)}</span><small>at ${plural(vacancy.minPoints, 'point')}${vacancy.minPoints < 11 ? `; 11: ${perDay(vacancy.profitMax)}` : ''}</small>`
          : money(row?.profitDay, row ? tone(row.profitDay) : '')}${row && contract && game ? `<small>Game: ${perDay(game.profitDay)}</small>` : ''}</td>
        <td data-label="Break-even" class="num">${row ? rateFmt(row.breakEvenRate) : dash}${game ? `<small>Game: ${rateFmt(game.breakEvenRate)}</small>` : ''}</td>
      </tr>`;
    }).join('');
    const vacated = rows.filter(r => r.afterMove);
    const vacant = rows.filter(r => r.advice && !r.entry.company.disabledAt), worth = [...vacant.filter(r => r.advice.worth && r.offer?.status !== 'ok'), ...vacated.filter(r => r.afterMove.worth)];
    const changes = rows.filter(ownChange);
    const moves = [...new Set(rows.map(r => r.move).filter(Boolean))];
    const changeGain = changes.reduce((a, r) => a + r.action[r.action.verdict].gain, 0) + moves.reduce((a, g) => a + g.gain, 0);
    const net = sum('profitDay'), inactive = hired.filter(r => r.contract.isInactive).length;
    $body.innerHTML = `
      <div class="tr-section-heading"><h3 class="tr-pane-title">Managers</h3>${help('How manager profit is calculated', `<p><strong>Value</strong> is the production a manager adds: each point gives every employee +2%, engines nothing. <strong>Pay</strong> is rate × points, every hour.</p><p><strong>Break-even</strong> is what a point earns here per hour. Below it, a manager of any level makes money. Above it, every point loses.</p>${profitPricingHelp}<p><strong>Game</strong> repeats the figure at the game's prices.</p><p>An <strong>inactive</strong> manager (offline 3 days) adds and costs nothing.</p><p><strong>Hiring:</strong> the first player who meets your offer gets the job. You don't pick. The game lists offers by rate, highest first. Post at the top offer's rate when that's under break-even. Otherwise post just under break-even and expect a slow fill. Ask for at least ${ManagerCore.SUGGESTED_MIN_POINTS} points. A third of recent hires had 1 point, and a manager earns you money per point.</p><p><strong>Cut pay</strong> asks a manager for the highest rate that still pays, which is just under break-even and no more than the top offer. They have to accept, and they may quit instead.</p><p><strong>Replace</strong> compares a market hire at the suggested rate and minimum with what the manager earns now. It can start once the 24 h lock ends. It assumes the slot sits empty about ${ManagerCore.GAP_HOURS.hire} h for an offer at the top and ${ManagerCore.GAP_HOURS.slow} h under it (the median age of open offers), and the gain must pay that back within ${ManagerCore.PAYBACK_DAYS} days.</p><p><strong>Fire</strong> only when a manager loses money and no allowed rate would pay.</p><p><strong>Move</strong> and <strong>Swap</strong> place your managers where their points are worth most, with the most points on the highest break-even. Each keeps their own pay. The game allows a move during the 24 h lock, but anyone moved can resign straight afterwards. Each manager moved must gain ₿${Figures.num(ManagerCore.CHURN.minGain)}/day, and a move beats a replace or fire only when it gains more.</p><p>A change, or a vacancy, must gain at least ₿${Figures.num(ManagerCore.CHURN.minGain)}/day after allowing for prices moving ${ManagerCore.CHURN.priceU * 100}%.</p>`)}</div>
      ${unpriced.length ? `<p class="tr-warn">Couldn't load the manager or the value of a point for ${unpriced.map(r => escapeHtml(companyName(r.entry.company))).join(', ')}. <button type="button" class="tr-link" data-reload>Retry</button>.</p>` : ''}
      <div class="tr-tiles">
        ${tile('Manager pay', perDay(-sum('costDay')), `${plural(hired.length, 'manager')}${inactive ? `, ${inactive} inactive` : ''}`, '', 'tr-neg')}
        ${tile('Value added', perDay(sum('valueDay')), 'from managers', '', 'tr-pos')}
        ${tile('Net', perDay(net), `Game: ${perDay(sum('profitDay', 'game'))}`, '', tone(net))}
        ${tile('Changes', `${changes.length + moves.length} suggested`, changes.length + moves.length ? perDay(changeGain) : 'all managers worth keeping')}
        ${vacant.length + vacated.length ? tile('Vacancies', `${worth.length} to post`, `of ${plural(vacant.length, 'company', 'companies')} without a manager${vacated.length ? `, ${vacated.length} after moves` : ''}`) : ''}
        ${band ? tile('Market rate', `${rateFmt(band.min)}–${rateFmt(band.max).slice(1)}`, 'per point per hour') : ''}
      </div>
      <div class="tr-emps-wrap"><table class="tr-emps tr-mgrs">
        <thead><tr><th scope="col">Company</th><th scope="col">Manager</th><th scope="col" class="num">Rate / point</th><th scope="col" class="num">Value / day</th>
          <th scope="col" class="num">Pay / day</th><th scope="col" class="num">Profit / day</th><th scope="col" class="num">Break-even</th></tr></thead>
        <tbody>${body}</tbody></table></div>`;
  }

  // Overview: the ordered assignment steps, after the hands and trainings
  // to do before them, and the same priorities as Next actions.
  let drawPlan, planDisplay;
  const openTool = (tab, text, target = '') =>
    `<button type="button" class="tr-link" data-go-tab="${tab}" ${target}>${text} →</button>`;

  function facts(pairs) {
    return `<dl class="trq-facts">${pairs.map(([label, value]) =>
      `<div><dt>${label}</dt><dd>${escapeHtml(value ?? '—')}</dd></div>`).join('')}</dl>`;
  }

  const searchText = (...parts) => parts.join(' ').toLowerCase();
  const dayMoney = hourly => hourly == null ? '—' : gainLabel(hourly * 24);
  const employeeLink = e => `<button type="button" class="tr-link" data-profile="employees" data-id="${escapeHtml(e._id)}">${escapeHtml(e.name)}</button>`;

  // The working tool an employee holds, for EmployeeAssignments' toolTile and toolHtml.
  function heldTool(emp) {
    if (!emp.toolItem || emp.toolStatus?.isBroken || !emp.toolStatus?.isUsable) return null;
    return planDisplay ? planDisplay.toolOf({ id: 'equipped:' + emp._id, bonus: emp.toolStatus.bonusPercent }, emp._id) : EmployeeAssignments.equippedTool(emp);
  }

  function equippedLabel(emp) {
    if (emp.toolStatus?.isBroken) return 'Broken tool';
    if (!emp.toolItem) return 'No tool';
    if (!emp.toolStatus?.isUsable) return 'Tool unavailable';
    const bonus = emp.toolStatus.bonusPercent;
    if (planDisplay) return planDisplay.toolText({ id: 'equipped:' + emp._id, bonus }, emp._id);
    // Capacity left as the game shows it, a percentage.
    const left = emp.toolItem.state / (emp.toolItem.maxState || 100) * 100;
    return `Tool +${Figures.num(bonus)}%${Number.isFinite(left) ? ` · ${Figures.num(left, 0, 1)}% left` : ''}`;
  }

  // An employee's tool on their own card: its hammer, bonus and what is left of
  // it. `next` is the one the plan gives them, null for none; undefined for theirs.
  function toolSlot(emp, next) {
    const tool = next === undefined ? heldTool(emp) : next && planDisplay.toolOf(next, emp._id);
    if (!tool) return `<div class="trp-tool"><small>${next === undefined ? equippedLabel(emp) : 'No tool'}</small>${EmployeeAssignments.toolTile(null)}</div>`;
    const label = escapeHtml(EmployeeAssignments.toolLabel(tool));
    return `<div class="trp-tool" role="group" aria-label="${label}" title="${label}">
      <span><b>+${Figures.num(Number(tool.bonus) || 0, 0)}%</b><small>${escapeHtml([tool.life, tool.owner].filter(Boolean).join(' · '))}</small></span>${EmployeeAssignments.toolTile(tool)}</div>`;
  }

  const profile = EmployeeProfile.create({ esc: escapeHtml, gameIcon, traitBadge, cardHero, productIcon, productName, companyLink, argText, happinessCause, pickText,
    toolSlot, traitText: traitDescription,
    companyTags: company => disabledTag(company) + (currentPlan() ? planTag(company) : '') });

  function employeeProfile(emp, entry, days) {
    const target = `data-go-emp="${escapeHtml(emp._id)}"`;
    const dest = plannedMove(emp._id)?.to;
    const move = dest && team.companies.find(x => x.company._id === dest);
    const to = move || entry, product = to.company.itemCode;
    const nextProduct = planDisplay?.switchTo.get(to.company._id);
    const next = currentPlan() && planDisplay?.assigned.has(emp._id) ? plannedTool(emp._id) : undefined;
    const toolChange = next !== undefined && next?.id !== (emp.toolItem ? 'equipped:' + emp._id : undefined);
    const planned = move || nextProduct || toolChange
      ? { company: to.company, product: nextProduct || product, from: nextProduct ? product : null, tool: toolChange ? next : undefined } : null;
    const keep = market && !taken.size && keepRows().find(r => r.emp._id === emp._id);
    const advised = keep && !move && actsHere(keep) && ['replace', 'fire'].includes(keepVerdict(keep)) && !lockOf(emp);
    const go = (tab, icon, text, cls = '') => `<button type="button" class="trp-go${cls}" data-go-tab="${tab}" ${target}>${gameIcon(icon)}${text}</button>`;
    return `${profile.assignment(emp, { company: entry.company, product: entry.company.itemCode }, planned)}
      ${profile.sheet(emp, { days, wage: emp.wage, money: companyIdle(emp, entry) ? null : EmployeeProfile.earnings(emp, productFor(entry.company.itemCode)) })}
      <div class="trp-actions">${pendingHand(emp) ? go('train', 'drill', 'Compare waiting hand', ' is-ready') : go('train', 'drill', 'Training cards')}
        ${go('keep', 'reroll', 'Keep or replace', advised ? ' is-advised' : '')}</div>
      ${advised ? `<p class="tr-warn">${escapeHtml(capitalised(keepWhy(keep)))}</p>` : ''}
      <h4>Traits</h4>${profile.traits(emp)}
      ${profile.history(emp)}`;
  }

  function employeeDirectory() {
    return team.companies.flatMap(entry => entry.employees.map(emp => {
      const company = entry.company, days = EC.workingDays(emp);
      const profit = employeeProfit(emp, entry, productFor(company.itemCode));
      const traits = (emp.traits || []).map(t => t.revealed === false ? 'hidden' : traitName(t.code) + argText(t));
      return {
        key: emp._id, title: emp.name, product: company.itemCode, days, profit,
        subtitle: companyName(company) + ' · ' + plural(days, 'day') + ' left',
        search: searchText(emp.name, companyName(company), productName(company.itemCode), ...traits),
        amount: dayMoney(profit), negative: profit < 0, kind: pendingHand(emp) ? 'Hand waiting' : awayNow(emp)?.text || 'per day',
        headingHtml: `${countryFlag(emp.nationality)} ${escapeHtml(emp.name)} <small>${genderSign(emp)}</small>${awayTag(emp)}`, careerGain: dayMoney(profit), daily: 'Profit a day',
        companies: [], detail: () => employeeProfile(emp, entry, days),
      };
    }));
  }

  function companyProfit(entry) {
    const p = productFor(entry.company.itemCode), estimate = entry.estimate;
    return p && estimate ? (estimate.production || 0) * p.perPP - (estimate.wageCost || 0) - (estimate.managerCost || 0) : null;
  }

  const PERSON = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12,4A4,4 0 0,1 16,8A4,4 0 0,1 12,12A4,4 0 0,1 8,8A4,4 0 0,1 12,4M12,14C16.42,14 20,15.79 20,18V20H4V18C4,15.79 7.58,14 12,14Z"/></svg>';
  function companyHead({ company: c, employees, rosterMissing }) {
    const cap = headcountCap(c), n = employees.length, text = `${n} of ${plural(cap, 'slot')} filled`;
    return {
      picture: companyTile(c),
      under: `<div class="trq-meta" data-company-focus="${escapeHtml(c._id)}">${escapeHtml(productName(c.itemCode))}
        ${rosterMissing ? '' : `<span class="trq-slots" role="img" aria-label="${text}" title="${text}">${Array.from({ length: Math.max(cap, n) }, (_, i) => `<i${i < n ? '' : ' class="is-open"'}>${PERSON}</i>`).join('')}</span>`}
        ${disabledTag(c)}${planTag(c)}</div>`,
      corner: `<div class="trq-corner">${gameLink(c, 'Open in game ↗')}</div>`,
    };
  }

  // Where a day's output goes: wages, the manager's pay and what is left.
  function moneyFlow({ company: c, estimate: est }, profit) {
    const margin = productFor(c.itemCode)?.perPP;
    if (!est) return '<p class="tr-warn">Output unavailable.</p>';
    const output = `<span title="Production an hour">${gameIcon('production')}<b>${fmtNum(est.production || 0)}</b> PP/hour</span>`;
    const wages = (est.wageCost || 0) * 24, pay = (est.managerCost || 0) * 24, day = v => '₿' + Figures.num(v, 2);
    const part = (cls, label, value, note = '') => `<div class="${cls}"><dt>${label}</dt><dd>${value}</dd>${note}</div>`;
    const costs = part('is-wages', 'Wages', day(wages)) + (pay ? part('is-pay', 'Manager', day(pay)) : '');
    if (profit == null) return `<div class="trq-flow"><div class="trq-flow-top">${output}</div><dl>${costs}${part('is-profit', 'Profit / day', '—')}</dl></div>`;
    const left = profit * 24, made = (est.production || 0) * margin * 24;
    // At a loss the costs fill the bar, and what the output doesn't cover is red.
    const parts = left < 0 ? [['is-wages', Math.max(0, wages + pay + left)], ['is-loss', -left]] : [['is-wages', wages], ['is-pay', pay], ['is-profit', left]];
    return `<div class="trq-flow">
      <div class="trq-flow-top">${output}<span title="Margin per production point">${productIcon(c.itemCode)}<b>₿${Figures.num(margin, 4)}</b> / PP</span>
        <span class="trq-flow-made"><b>${day(made)}</b> output / day</span></div>
      <div class="trq-flow-bar" aria-hidden="true">${parts.filter(([, v]) => v > 0).map(([cls, v]) => `<i class="${cls}" style="flex-grow:${v.toFixed(4)}"></i>`).join('')}</div>
      <dl>${costs}${part(left < 0 ? 'is-loss' : 'is-profit', left < 0 ? 'Loss / day' : 'Profit / day', gainLabel(left))}</dl></div>`;
  }

  // Each good's margin per PP against the company's own, as bars either side of it.
  function marginBars(row) {
    const now = row.now.live;
    if (!(now > 0)) return '';
    const goods = [{ ...row.now, own: true }, ...row.alternatives].filter(g => g.live != null).map(g => ({ ...g, by: g.live / now - 1 }));
    if (goods.length < 2) return '';
    // At least 5% to each side in use, so that near ties look it.
    const over = Math.max(0, ...goods.map(g => g.by)), under = Math.max(0, ...goods.map(g => -g.by));
    const right = over ? Math.max(.05, over) : .004, left = under ? Math.max(.05, under) : .004;
    const at = v => 100 * (v + left) / (left + right), zero = at(0);
    const target = row.report?.to || row.hold?.to;
    return `<ul class="trq-margins" style="--zero:${zero.toFixed(2)}%" aria-label="Margin per PP at today's prices">${goods.sort((a, b) => b.live - a.live).map(g => {
      const from = Math.min(zero, at(g.by)), wide = Math.abs(at(g.by) - zero);
      return `<li class="${g.own ? 'is-own' : g.by < 0 ? 'is-under' : 'is-over'}${g.code === target ? ' is-target' : ''}">
        <span class="trq-good">${productIcon(g.code)}<span>${escapeHtml(productName(g.code))}</span>${g.spike ? '<span class="tr-badge tr-badge-spike" title="Far above the game\'s average price">Spike</span>' : ''}</span>
        <span class="trq-margin-bar" aria-hidden="true"><i style="left:${from.toFixed(2)}%;width:${wide.toFixed(2)}%"></i></span>
        <b>₿${Figures.num(g.live, 4)}</b><small>${g.own ? 'now' : `${g.by < 0 ? '−' : '+'}${Figures.num(Math.abs(g.by) * 100, 1)}%`}</small></li>`;
    }).join('')}</ul>`;
  }

  // The product: the switch the plan makes, if any, then the margins.
  function productCard(row, days) {
    if (!row) return planRunning() ? `<div class="tr-refine" role="status"><span>Comparing products…</span>${EmployeeAssignments.busyBar()}</div>` : '<p class="tr-muted">No comparison available.</p>';
    const w = row.report, good = (code, title) => `<div class="trq-switch-good"><span class="trq-tile" style="--tier:${rarityColour(market.rarity?.[code])}">${productIcon(code)}</span><span><small>${title}</small><strong>${escapeHtml(productName(code))}</strong></span></div>`;
    const back = w && Number.isFinite(w.payback) ? Math.max(0, w.payback) : null;
    return `${w ? `<div class="trq-switch">${good(w.from, 'Now')}<i class="trq-way" role="img" aria-label="to">→</i>${good(w.to, 'Switch to')}
        <div class="trq-figure"><b class="${tone(w.gain.live)}">${perDay(w.gain.live)}</b><small class="trq-price">${productIcon('concrete')}${Figures.num(w.concrete)} concrete</small></div>
        ${back == null ? '' : `<div class="trq-payback" title="The concrete is earned back in ${fmtNum(back)} of the plan's ${plural(days, 'day')}"><span aria-hidden="true"><i style="width:${Math.min(100, 100 * back / days).toFixed(2)}%"></i></span><small>Pays back in ${fmtNum(back)} of ${plural(days, 'day')}</small></div>`}</div>` : ''}
      ${row.excluded ? `<p class="tr-warn">${escapeHtml(row.excluded.reason)}</p>` : ''}${marginBars(row)}`;
  }

  function companyProfile(entry, profit, manager) {
    const { company: c } = entry, plan = currentPlan();
    const row = plan?.products && market && EmployeeProducts.rows([{ id: c._id, product: c.itemCode, disabled: !!c.disabledAt }], plan, market)[0];
    const [verdict, cls] = row ? EmployeeProducts.VERDICT[row.verdict] : [];
    const section = (title, badge, link, body) => `<section class="trq-section"><div class="trq-section-head"><h4>${title}</h4>${badge}${link}</div>${body}</section>`;
    return moneyFlow(entry, profit)
      + section('Product', verdict ? `<span class="tr-badge ${cls}">${verdict}</span>` : '', openTool('products', 'Compare products'), productCard(row, plan?.days))
      + section('Manager', '', openTool('managers', 'Managers'), manager ? managerCard(manager) : '')
      + (entry.rosterMissing ? '<p class="tr-warn">Employee list unavailable.</p>' : '');
  }

  function companyDirectory() {
    return team.companies.map(entry => {
      const { company: c, employees } = entry, profit = companyProfit(entry);
      return {
        key: c._id, title: companyName(c), product: c.itemCode, profit,
        subtitle: productName(c.itemCode) + ' · ' + employees.length + '/' + headcountCap(c) + ' slots',
        search: searchText(companyName(c), productName(c.itemCode), entry.managerUser?.username, ...employees.map(e => e.name)),
        amount: dayMoney(profit), negative: profit < 0, kind: closes(c._id) ? 'Plan disables it' : opens(c._id) ? 'Plan enables it' : c.disabledAt ? 'Disabled' : 'per day',
        companies: entry.rosterMissing ? [] : [c._id], head: () => companyHead(entry), detail: () => companyProfile(entry, profit, managerRows().find(r => r.entry === entry)),
      };
    });
  }

  const countryFlag = id => {
    const country = countries?.find(c => c._id === id);
    return country?.code ? `<span title="${escapeHtml(country.name)}">${flag(country.code)}</span>` : '';
  };
  const genderSign = e => e.gender === 'female' ? '♀' : e.gender === 'male' ? '♂' : '';

  // Match the current workforce, before any moves or equipment changes.
  function workforceRow(companyId, employeeId, tool) {
    const index = team.companies.findIndex(x => x.company._id === companyId);
    const entry = team.companies[index];
    if (!entry) return '';
    const { company, employees } = entry;
    const header = `<div class="trq-workplace"><span>#${index + 1}</span>${productIcon(company.itemCode)}
      ${countryFlag(entry.region?.country)}${companyLink(company)}
      <small>${employees.length}/${headcountCap(company)}</small></div>`;
    const paused = company.disabledAt ? '<div class="tr-warn">Paused · No work, ageing or training</div>' : '';
    if (!employeeId) return header + paused;
    const e = employees.find(x => x._id === employeeId);
    if (!e) return '';
    const traits = e.traits || [];
    const shown = traits.length > 3 ? traits.slice(0, 2) : traits;
    const extra = traits.slice(shown.length);
    const profit = employeeProfit(e, entry, productFor(company.itemCode));
    const stat = (icon, value, label, tone = '') => value == null ? '' :
      `<span class="${tone}" title="${label}">${gameIcon(icon)}${value}</span>`;
    const first = e.name.split(' ')[0];
    const short = employees.some(other => other !== e && other.name.split(' ')[0] === first) ? e.name : first;
    return header + paused + `<div class="trq-worker">
      <div><div class="trq-identity">${countryFlag(e.nationality)}
        <button type="button" class="tr-link" data-profile="employees" data-id="${escapeHtml(e._id)}" title="${escapeHtml(e.name)}">${escapeHtml(short)}</button>
        <span>${genderSign(e)} ${e.age}</span>${awayTag(e)}
        ${stat('wage', profit == null ? null : (profit >= 0 ? '+' : '') + Figures.num(profit * 24, 2), 'Estimated daily profit', profit < 0 ? 'trq-negative' : 'trq-positive')}</div>
        <div class="trq-metrics">${stat('production', e.breakdown?.production?.total, 'Production')}
          ${stat('luck', e.breakdown?.luck?.total ?? e.base?.luck, 'Luck', 'trq-positive')}${stat('responsibility', Math.round(e.happinessBreakdown.value), 'Happiness', 'trq-positive')}
          ${stat('production', e.productionBonus ? Math.round(e.productionBonus.total) + '%' : null, 'Production bonus')}</div></div>
      <div class="trq-badges">${shown.map(t => traitBadge(t.code, 24)).join('')}
        ${extra.length ? `<span title="${escapeHtml(extra.map(t => traitName(t.code)).join(', '))}">+${extra.length}</span>` : ''}
        ${e.toolStatus?.isBroken ? '<strong>Broken</strong>' : ''}${tool}</div></div>`;
  }

  const traitBadges = emp => (emp.traits || []).map(t => traitBadge(t.revealed === false ? null : t.code, 22, 'Hidden trait')).join('');

  // A company's slots as seats: who sits in each, with their tool, traits and
  // today's profit, and the free ones, which open its candidates.
  function companyLineup(ids, after, profile, employeeId) {
    return ids.map(id => {
      const entry = team.companies.find(x => x.company._id === id);
      if (!entry) return '';
      const { company } = entry;
      const product = (after && planDisplay.switchTo.get(id)) || company.itemCode;
      const staff = after ? team.companies.flatMap(x => x.employees.filter(e =>
        (plannedMove(e._id)?.to || x.company._id) === id)) : entry.employees;
      const earns = e => { const home = team.companies.find(x => x.employees.includes(e)); return employeeProfit(e, home, productFor(home.company.itemCode)); };
      const list = staff.map(e => {
        const next = after && planDisplay.assigned.has(e._id) ? plannedTool(e._id) : undefined;
        const tool = next === undefined ? heldTool(e) : next && planDisplay.toolOf(next, e._id);
        const changed = next !== undefined && next?.id !== (e.toolItem ? 'equipped:' + e._id : undefined);
        const source = after && plannedMove(e._id) && team.companies.find(x => x.employees.includes(e));
        // Today's profit is theirs where they work now, so the plan's line-up goes without.
        const profit = after ? null : earns(e);
        const held = tool ? EmployeeAssignments.toolLabel(tool) : next !== undefined ? 'No tool' : equippedLabel(e), broken = next === undefined && e.toolStatus?.isBroken;
        return `<li class="trq-seat${e._id === employeeId ? ' trq-subject' : ''}">
          <span class="trq-held${broken ? ' is-broken' : ''}" role="img" aria-label="${escapeHtml(held)}" title="${escapeHtml(held)}">${EmployeeAssignments.toolTile(tool, { bonus: true })}</span>
          <div>${employeeLink(e)}
            <div class="trq-who">${countryFlag(e.nationality)}<span>${genderSign(e)} <span title="Age">${e.age}</span></span>${awayTag(e)}
              ${profit == null ? '' : `<b class="trq-earns${profit < 0 ? ' is-loss' : ''}" title="Estimated daily profit">${gainLabel(profit * 24)}<small>/day</small></b>`}</div>
            ${e.traits?.length ? `<div class="trq-has">${traitBadges(e)}</div>` : ''}
            ${source || changed && next ? `<small>${source ? `← ${companyLink(source.company)}` : ''}${changed && next ? ' <span class="tr-badge tr-badge-train">New tool</span>' : ''}</small>` : ''}</div></li>`;
      }).join('');
      const cap = headcountCap(company), open = entry.rosterMissing || (after ? isOff(id) : company.disabledAt) ? 0 : Math.max(0, cap - staff.length);
      const free = `${EmployeeAssignments.toolTile(null)}<span>Open slot</span>`;
      const vacant = (after || isOff(id) ? `<li class="trq-seat is-open">${free}</li>`
        : `<li><button type="button" class="trq-seat is-open" data-go-tab="hire" data-go-company="${escapeHtml(id)}" aria-label="Open slot: compare candidates">${free}</button></li>`).repeat(open);
      // On the company's own page its name and product are above, unless the plan changes them.
      const title = profile && product === company.itemCode && !(after && isOff(id)) ? '' : `<h4>${productIcon(product)} ${profile ? '' : companyLink(company)} <small>${escapeHtml(productName(product))}</small> ${after ? isOff(id) ? ` ${DISABLED_BADGE}` : '' : disabledTag(company)}
        <small class="trq-count">${cap <= 12 ? `<span class="trq-pips" aria-hidden="true">${Array.from({ length: Math.max(cap, staff.length) }, (_, i) => `<i${i < staff.length ? ' class="is-on"' : ''}></i>`).join('')}</span>` : ''}${staff.length} / ${cap}<span class="trq-sr"> slots</span></small></h4>`;
      return `${title}<ul class="trq-seats">${list}${vacant || (list ? '' : '<li>Empty</li>')}</ul>`;
    }).join('');
  }

  const priorities = EmployeePriorities.create({ actions, preview: handCareers.preview, coworker: coworkerName,
    get market() { return market; },
    planRunning,
    ui: { esc: escapeHtml, employeeLink, companyLink, argText, pricesNote, openTool, capitalised, awayTag, productIcon, traitBadge, gameIcon, cardHero, companyTile },
  });
  const priorityRow = priorities.row;

  function renderPlan({ all, profit, priced, energy, bar, breakdown }) {
    const result = currentPlan(), display = result && planDisplay;
    const blocked = taken.size > 0;
    const steps = !blocked && display ? display.tasks.map(task => ({
      ...task, amount: gainLabel(task.value), negative: task.value < 0,
      context: `${task.kind} · ${plural(result.days, 'day')}`, careerGain: gainLabel(task.value),
      daily: gainLabel(task.value / result.days) + '/day',
    })) : [];
    // They run out, so they come first.
    const toAnswer = blocked ? [] : events.rows();
    // What to train before the plan's steps, since a new card can change
    // where someone works best: the waiting hands, and the trainings the
    // energy on hand pays for.
    const first = [];
    const trainFirst = (row, title) => { first.push({ ...row, title }); return row; };
    const train = [], hire = [];
    if (!blocked && market) {
      for (const { emp, entry } of waitingHands()) train.push(trainFirst(priorityRow({ kind: 'hand', emp, entry, hand: pendingHand(emp) }), `Pick a card for ${emp.name}`));
      const { ready, fire, losing } = energyActions(), early = trainTagged();
      for (const keep of fire) hire.push(priorityRow({ ...keep, keep, kind: 'fire' }));
      for (const r of ready) {
        const row = priorityRow(r);
        (r.kind === 'train' ? train : hire).push(r.kind === 'train' && early.has(r.emp._id) ? trainFirst(row, row.heading) : row);
      }
      for (const row of losing) hire.push(priorityRow(row));
    }
    // Which companies the plan runs, when it picks them, and whether running fewer costs money.
    const runs = display && result.companies, cost = !!runs?.fewer && result.gain < 0;
    const metric = (label, text, cls = '') => `<div><small>${label}</small><strong class="${cls}">${text}</strong></div>`;
    const stats = `<div class="trq-stats">
      ${cost ? metric(`Cost a day · ${runs.on} of ${runs.today} companies`, gainLabel(result.gain / result.days), 'trq-gain trq-negative')
        : metric('Plan gain' + (display ? ' · ' + plural(result.days, 'day') : ''), display ? gainLabel(result.gain) : '…', 'trq-gain')}
      ${metric('Staff profit/day', market && priced ? gainLabel(profit * 24) : '—')}
      ${metric('Energy', energy == null ? '—' : energy + (bar?.max ? ' / ' + bar.max : ''), 'trq-energy')}
      ${metric('Employees', all.length)}${metric('Companies', team.companies.length)}
      ${metric('Product switches', display && result.products ? display.switchTo.size : '—')}
      ${metric('Tool changes', display ? display.toolChanges : '—')}
    </div>`;
    const staff = employeeDirectory(), companies = companyDirectory();
    const summary = (...items) => `<div class="trq-stats trq-summary">${items.join('')}</div>`;
    const metrics = {
      3: summary(metric('Employees', staff.length), metric('Hands waiting', all.filter(e => pendingHand(e)).length),
        metric('Retiring in 7 days', staff.filter(e => e.days <= 7).length), metric('Losing money', staff.filter(e => e.profit < 0).length)),
      4: summary(metric('Companies', companies.length), metric('Open slots', team.companies.reduce((n, x) =>
        n + (x.rosterMissing || x.company.disabledAt ? 0 : Math.max(0, headcountCap(x.company) - x.employees.length)), 0)),
        metric('Switches', display && result.products ? display.switchTo.size : '—'),
        metric('No manager', team.companies.filter(x => !x.company.disabledAt && x.manager === null).length)),
    };
    const pending = !blocked && market && refining();
    // Whether steps are still to come: a link's step waits for them.
    const waiting = !blocked && (!market || !plan || !!pending);
    const settings = openTool('assignments', 'Full report');
    const warnings = [];
    if (display && result.excluded.length) {
      const names = result.excluded.map(x => team.companies.find(e => e.company._id === x.company))
        .filter(Boolean).map(e => companyName(e.company));
      warnings.push(names.length ? 'Excluded from plan: ' + names.join(', ') : plural(result.excluded.length, 'company', 'companies') + ' excluded');
    }
    if (display && result.cancelled) warnings.push('Search cancelled early');
    if (display && result.warnings.length) warnings.push(...result.warnings);
    if (team.companies.some(x => x.rosterMissing)) warnings.push('Some rosters are missing');
    const left = new Set((display ? result.excluded : []).map(x => x.company));
    const away = display ? EmployeePlanner.awayNote(team.companies.filter(x => !left.has(x.company._id))
      .flatMap(x => x.employees).filter(awayNow).map(e => e.name)) : '';
    const kept = team.companies.filter(x => team.held?.includes(x.company._id) && !x.company.disabledAt && !x.rosterMissing && x.employees.length < headcountCap(x.company));
    // Values from an earlier load say so.
    const since = display && result.since ? Figures.time(result.since) : null;
    const notice = `${pending ? actionsStatus(pending) : ''}
      ${since ? `<p class="tr-calc-sub">Nothing changed in your companies since ${since}, so this is what was worked out then. <button type="button" class="tr-link" data-reload>Work it out again</button></p>` : ''}
      ${runs && runs.limit < runs.most ? `<p class="tr-calc-sub">Planning for ${plural(runs.limit, 'company', 'companies')}; you can run ${runs.most}. ${openTool('assignments', 'Change')}</p>` : ''}
      ${kept.length ? `<p class="tr-calc-sub">Hire in ${kept.map(x => companyLink(x.company)).join(' and ')} first: you started a hire there in the game, so the plan keeps ${kept.length > 1 ? 'those slots' : 'that slot'} free. Once a company is full, you can't hire from the candidates you paid for.</p>` : ''}
      ${away ? `<p class="tr-calc-sub">${escapeHtml(away)}</p>` : ''}
      ${first.length && steps.length ? '<p class="tr-calc-sub">Train first: a new card can change the best moves. Then <button type="button" class="tr-link" data-reload>reload your employees</button> for a new plan.</p>' : ''}
      ${warnings.length ? `<p class="tr-warn">${escapeHtml(warnings.join(' · '))} · ${settings}</p>` : ''}`;
    const pause = blocked ? 'A training choice is awaiting confirmation. <button type="button" class="tr-link" data-reload>Reload employees</button>' : '';
    drawPlan({
      player: team.username, groups: [[...toAnswer, ...first, ...steps], train, hire, staff, companies], metrics, planned: !!display, pending, waiting, stats, notice, breakdown,
      empty: pause ? [pause, pause, pause] : [
        planRunning() ? 'Comparing company assignments and tools…' : `${display ? 'No changes recommended.' : 'No plan available.'} ${settings}`,
        pending ? 'Checking training priorities…' : `No pending hands or recommended trainings. ${openTool('train', 'Training cards')}`,
        pending ? 'Checking hiring priorities…' : `No hires or replacements recommended. ${openTool('hire', 'Compare candidates')}`,
      ],
    });
  }

  function renderTeam() {
    if (!team) return;
    renderManagers();
    const all = team.companies.flatMap(x => x.employees);
    const { prod, wage, mgr, boxes, profit, priced } = teamTotals();
    const energy = energyNow(), bar = team.energyBar;
    const total = team.totalProfit;
    const totalAvailable = total && !total.statsMissing && !total.unpriced;
    const totalNote = !total ? 'could not load total profit'
      : total.statsMissing ? 'work history unavailable; requires a Premium API key'
      : total.unpriced ? 'some products unpriced'
      : total.missing ? escapeHtml(total.missing)
      : !total.projectedSelfWork ? 'self-work estimate unavailable'
      : `${perDay(total.total - total.self + total.projectedSelfWork.profit)} with ${total.projectedSelfWork.energy} energy spent on self-work in ${escapeHtml(total.projectedSelfWork.company.name || productName(total.projectedSelfWork.company.itemCode))}`;
    const missing = team.companies.filter(x => x.rosterMissing);
    const breakdown = `
      ${team.missing.length ? `<p class="tr-warn">${EmployeeSummaryCard.missingText(team.missing, { link: (x, text) => gameLink({ _id: x.id }, text) })} <button type="button" class="tr-link" data-reload>Retry</button>.</p>` : ''}
      ${missing.length ? `<p class="tr-warn">Employee lists failed to load for ${missing.map(x => escapeHtml(companyName(x.company))).join(', ')}. Recommendations omit these companies. <button type="button" class="tr-link" data-reload>Retry</button>.</p>` : ''}
      <div class="tr-section-heading"><h3 class="tr-pane-title">Summary</h3>${help('How summary totals are calculated', `${profitPricingHelp}<p><strong>Employee profit</strong> uses current employee estimates at today's prices, after wages and manager pay. It excludes engines and self-work.</p><p><strong>Total profit</strong> combines current engine output with employee output from the last full UTC day. It uses today's prices and subtracts wages and manager pay. It excludes self-work.</p><p>The estimate below Total profit adds self-work using one full energy bar and your Production stat. It uses today's prices at your company with the highest margin per production point. It assumes space in production storage and does not include energy regenerated while working.</p>`)}</div>
      <div class="tr-tiles">
        ${tile('Employees', all.length, `${team.companies.length} companies`)}
        ${tile('Production', `${Figures.num(prod * 24, 2)} PP/day`, 'from employees')}
        ${tile('Wages', perDay(-wage * 24), 'employees', '', 'tr-neg')}
        ${tile('Manager pay', perDay(-mgr * 24), '', '', mgr ? 'tr-neg' : '')}
        ${tile('Employee profit', market ? perDay(profit * 24) : '…', priced ? 'after wages and manager pay' : 'some products unpriced', '', market ? tone(profit) : '')}
        ${tile('Total profit', totalAvailable ? perDay(total.total - total.self) : 'Unavailable', totalNote, '', totalAvailable ? tone(total.total - total.self) : '')}
        ${tile('Toolboxes', `${Figures.num(boxes * 24, 2)}/day`)}
        ${energy == null ? '' : tile('Energy', `${energy}${bar?.max ? ` / ${bar.max}` : ''}`, escapeHtml(energyFullText()), 'tr-energy')}
      </div>
      `;
    renderPlan({ all, profit, priced, energy, bar, breakdown });
    renderEmployees();
    if (market) for (const fn of watchers) fn(snapshot());
  }

  // One load at a time: a call during a load gets that load's promise.
  let loading = Promise.resolve();
  let loadError = null;
  // `again`: everything is worked out again, whatever is kept from the last load.
  function runLoad(username, again = false) {
    if (!busy) loading = loadAccount(username, again);
    return loading;
  }

  async function loadAccount(username, again) {
    busy = true;
    setStatus('');
    steps.reset();
    loadError = null;
    try {
      const loaded = await loadTeam(username, () => { refreshMarket(); loadCountries(); });
      steps.setStep(5, 'active', { sub: 'Finishing prices and preparing recommendations' });
      await marketLoad;
      if (!view.restore && team?.username !== loaded.username) {
        view.mode = 'planner';
        view.item = null;
        view.spot = null;
        view.restore = true;
      }
      // Until here the page keeps what it shows: the team on it, or none.
      liveSync.loading();
      const prepared = market?.ppValue ? await prepare(loaded, again) : null;
      team = loaded;
      if (prepared) {
        ({ market } = prepared.found);
        prepared.found.take();
        prepared.take();
      }
      liveSync.loaded();
      // Before anything is valued: the day's rerolls price the hires.
      hire.loaded();
      startPlan();
      // Refresh the selected employee from the game (trainings, traits and
      // wage change between visits), or select the next one to train.
      const want = [view.emp, input.pick].find(id => findEmployee(id));
      view.emp = null;
      useEmployee(want || defaultPick());
      // Over every tab, whose figures all go without them.
      setStatus(team.missing.length ? EmployeeSummaryCard.missingText(team.missing) : '');
      RecentPlayers.remember(team.username);
      renderTeam();
      renderHire();
      renderFire();
      $shell.classList.remove('hidden');
      showTab(view.tab);
      steps.setStep(5, 'done', { sub: 'Overview and recommendations ready' });
      steps.fadeOut(400);
    } catch (err) {
      console.warn('[training] load failed', err);
      loadError = err;
      steps.hide();
      setStatus(err.message || String(err), true);
    } finally {
      busy = false;
    }
  }

  // --- Worked out ahead ---
  // A team's first values take seconds on a slow phone. They are worked out
  // in steps, the page answering in between, before the team (or its plan)
  // is put on the page, which then draws them at once.
  // EmployeeSummary's `ahead`: resolves to what puts it in place. If it
  // fails, the page works the same out as it draws, and says what is wrong.
  const workAhead = there => inSteps(actions.ahead(there)).catch(err => { console.warn('[training] could not work ahead', err); return () => {}; });
  // For an account just read: `found`, what an earlier load kept for it, and
  // `take`, its first values, with the plan kept or while one is searched for.
  async function prepare(loaded, again) {
    const found = await inSteps(kept.look({ team: loaded, market, settings: EmployeeAssignments.loadedSettings(loaded), again }));
    const settings = assignments.settingsFor(loaded), had = found.get('plan', EmployeeKeptPlan.settingOf(settings));
    return { found, take: await workAhead({ team: loaded, market: found.market, settings,
      plan: had ? EmployeeAssignments.planBrief(had.result, found.snapshot) : { running: true } }) };
  }
  // The planner's search for the team now on the page. Nothing is priced
  // before it has started: card values wait for the tools it hands out.
  function startPlan() {
    planStarting = true;
    plan = null;
    try { assignments.refresh(); assignments.run({ auto: true }); } finally { planStarting = false; }
    if (!plan) planned(null);
    inSteps(actions.keepAhead()).catch(err => console.warn('[training] could not start on the verdicts', err));
  }
  // What the planner answers: { running: true }, its plan, or null for none.
  function planned(result, display) {
    if (planStarting && !result) return;
    planDisplay = display;
    plan = result;
    if (result && !result.running) lastPlan = { plan: result, team, market };
    handCareers.prefetch();
    renderResult();
    renderTeam();
    renderFire();
    renderProducts();
    if (!result?.running) renderAfter(['recruitPlan']);
  }

  // The best employee to train next, or the first one.
  const defaultPick = () => feedRows().find(r => r.kind === 'train' && r.ready && !benched(r.emp._id))?.emp._id || allEmployees()[0]?._id || '';

  function useEmployee(id) {
    const found = findEmployee(id);
    if (found) input = { ...inputsFor(found.emp, found.entry), pick: id, hand: pendingHand(found.emp) };
    renderResult(); renderFire(); renderTeam();
  }

  // --- The employee tabs: side roster, header, I took this ---
  // Desktop: every employee down the side, by company, to switch between
  // them while staying on the tab. Phones use the picker instead.
  function renderSide() {
    const verdicts = verdictsOf();
    const topTrain = trainTagged();
    $side.innerHTML = team.companies.map(entry => {
      const { company, employees } = entry;
      if (!employees.length) return '';
      const co = `--co:${companyColour(company)}`;
      return `<div class="tr-side-co" style="${co}">${companyLinkHtml(company)} <span class="tr-muted">${employees.length} of ${headcountCap(company)}</span>${disabledTag(company)}</div>
        <ul>${employees.map(emp => {
          const left = Math.max(0, (emp.potentialMax || 0) - (emp.potential || 0));
          const on = emp._id === input.pick;
          return `<li><button type="button" class="tr-side-emp" data-side-emp="${emp._id}"${on ? ' aria-current="true"' : ''} style="${co}">
            <span class="tr-side-name">${escapeHtml(emp.name)}<small>Age ${emp.age} · Prod ${paidProd(emp)} · ${plural(left, 'training')} left</small></span>
            <span class="tr-badges">${flagsOf(emp, entry, verdicts, topTrain)}</span></button></li>`;
        }).join('')}</ul>`;
    }).join('');
    const $on = $side.querySelector('[aria-current]');
    if ($on && ($on.offsetTop < $side.scrollTop || $on.offsetTop + $on.offsetHeight > $side.scrollTop + $side.clientHeight)) {
      $side.scrollTop = $on.offsetTop - $side.clientHeight / 3;
    }
  }

  // The selected employee at a glance, over Train and Keep or replace.
  function renderEmpHead() {
    const found = findEmployee(input.pick);
    if (!found) { $empHead.innerHTML = ''; return; }
    const { emp, entry } = found;
    const p = productFor(entry.company.itemCode);
    const profit = employeeProfit(emp, entry, p);
    const left = Math.max(0, (emp.potentialMax || 0) - (emp.potential || 0));
    const stat = k => `${STAT_SHORT[k]} ${statCell(emp, k, base => `<b>${base}</b>`)}`;
    const hb = emp.happinessBreakdown;
    const hand = pendingHand(emp);
    const status = hand ? `<p class="tr-emp-status"><span class="tr-badge tr-badge-hand">Hand</span> ${RARITY_NAME[hand.rarity]} hand waiting${hand.drawnAt ? `, dealt ${utcTime(new Date(hand.drawnAt))}` : ''}.${view.tab === 'train' ? '' : ` <button type="button" class="tr-link" data-go-tab="train" data-go-emp="${emp._id}">Rank it</button>`}</p>`
        : doneToday(emp) ? `<p class="tr-emp-status">Trained today. Next training at 00:00 UTC, in ${escapeHtml(formatDuration(untilReset()))}.</p>` : '';
    $empHead.innerHTML = `<div class="tr-emp-name"><strong>${employeeLink(emp)}</strong> <span class="tr-muted">${companyLinkHtml(entry.company)}${p ? ` (${Figures.num(p.ratio, 2)}×)` : ''}</span>${disabledTag(entry.company)}${awayTag(emp)}</div>
      <div class="tr-emp-facts"><span>Age <b>${emp.age}</b> · ${plural(EC.workingDays(emp), 'working day')}</span>
        <span>${stat('production')} · ${stat('responsibility')} · ${stat('luck')}</span>
        <span><b>${left}</b> of ${emp.potentialMax || 0} trainings left</span>
        ${hb && typeof hb.value === 'number' ? `<span class="${mayQuit(emp) ? 'tr-warn' : ''}">Happiness <b>${fmtNum(hb.value)}</b></span>` : ''}
        <span>Profit <b class="${profit != null && profit < 0 ? 'tr-neg' : ''}">${dailyProfitFmt(profit)}</b></span></div>
      ${status}`;
  }

  // The server resolves derived stats, coworkers and random outcomes together.
  // Record the choice, then require that authoritative snapshot before advising.
  function takeSlot(slot) {
    const found = findEmployee(input.pick);
    if (!found || !input.hand) return;
    const c = slotCard(input.hand.slots[slot]);
    if (!c) return;
    const emp = found.emp;
    invalidateTraining(found.entry.company._id, team.userId);
    liveSync.take(emp, { text: c.card === 'wildCard' ? 'Wild card' : `${cardTitle(c)}: ${effectText(c, handOn())}`, card: c.card });
    actions.dropPricing();
    plan = null;
    renderResult();
    renderEmpHead();
    $calc.querySelector('.tr-emp-took')?.focus({ preventScroll: true });
    // Advice is paused until the reload, so the other parts only swap in
    // their notices; the open tab's first.
    const parts = ['picker', 'assignments', 'team', 'fire', 'recruitForm'];
    const first = { overview: 'team', employees: 'team', keep: 'fire', hire: 'recruitForm', train: 'picker' }[view.tab];
    requestAnimationFrame(() => renderAfter([first, ...parts.filter(x => x !== first)].filter(Boolean)));
    liveSync.confirm(emp._id);
  }

  // Every part redrawn from the current team, the plan first.
  function refreshAdvice() {
    startPlan();
    useEmployee(findEmployee(input.pick) ? input.pick : defaultPick());
    renderHire();
    showTab(view.tab);
  }

  // What the game was seen to record for an employee (EmployeeLiveSync's confirmed).
  const confirmedText = ({ pick, newHand }) => pick ? pickText(pick) : newHand === 'reroll' ? 'a new hand (Reroll)' : 'a new hand';
  // A training history entry as the game resolved it: the card, then what it did.
  function pickText(h) {
    if (h.card === 'reroll') return 'Reroll: new hand';
    const o = h.outcome || {};
    const c = h.card === 'habit' && h.traitTo2 ? { card: 'habitPair' } : h.card === 'negotiation' ? { card: 'negotiation', drop: h.delta }
      : h.card === 'secondWind' ? { card: 'secondWind', gain: h.delta } : { card: h.card, stat: h.stat, delta: h.delta };
    const did = [
      ...EC.currentTraits(o.gained || []).map(g => `gained ${traitName(g.code)}`),
      ...EC.currentTraits((o.lost || []).map(code => ({ code: typeof code === 'string' ? code : code?.code }))).map(g => `lost ${traitName(g.code)}`),
      o.stat && o.statGain ? statGainText(o.stat, o.statGain) : null,
      o.missed ? `missed (${Math.round(100 * (o.chance || 0))}% chance)` : null,
      o.moved ? `${o.moved.points} points from ${STAT_SHORT[o.moved.from] || o.moved.from} to ${STAT_SHORT[o.moved.to] || o.moved.to}` : null,
      o.coworker ? `${statGainText(o.coworker.stat, o.coworker.gain)} for ${o.coworker.name}` : null,
      o.boost ? 'next hand never Common' : null,
      o.age != null ? `age now ${o.age}` : null,
      o.potentialMax != null ? `potential now ${o.potentialMax}` : null,
      o.wageExpectation != null ? `wage expectation now ${Math.round(o.wageExpectation * 100)}%` : null,
      o.contractUntil ? `locked in to ${utcDay(o.contractUntil)}` : null,
    ].filter(Boolean);
    return `${h.card === 'wildCard' ? 'Wild card' : cardTitle(c) || h.card}${did.length ? `: ${did.join(', ')}` : ''}`;
  }

  const onPage = () => location.hash.split('?')[0] === '#training';

  // The address of what is on show. `step`: the player went here, a new entry
  // in the browser's history with this state (HistoryTrail.next); without it
  // the entry on show is brought up to date.
  function writeState(step) {
    if (!team || !onPage()) return;
    // Another account's address waits for that account to load. If it couldn't,
    // the next step is taken in the one still on show.
    const named = hashParams().get('u');
    if (named && named.toLowerCase() !== team.username.toLowerCase() && (busy || !step)) return;
    const params = new URLSearchParams({ u: team.username });
    if (view.mode !== 'planner') params.set('view', view.mode);
    if (view.item) params.set('item', view.item);
    if (view.tab !== 'overview') params.set('tab', view.tab);
    if (input.pick) params.set('emp', input.pick);
    writeHash('training', params, step && { push: true, state: step });
  }

  // Kept with an entry as it is left, for coming back to it.
  function keepSpot() {
    if (team && onPage()) history.replaceState({ ...history.state, spot: { ...drawPlan.spot(), top: $inspector.open ? $inspector.scrollTop : 0 } }, '');
  }

  // `step`: the player opened it. `write: false`: its address follows with the next step.
  function showTab(tab, { reveal = false, step = false, write = true } = {}) {
    const panel = Object.hasOwn(panels, tab) && onPage();
    const opens = panel && view.tab === 'overview';
    view.tab = panel ? tab : 'overview';
    if (view.restore && team && onPage()) {
      const { mode, item, spot } = view;
      view.restore = false;
      view.spot = null;
      drawPlan.show(mode, item, spot);
    }
    const pane = tab === 'settings' ? 'assignments' : tab;
    for (const p of $inspector.querySelectorAll('[data-pane]')) p.hidden = !panel || p.dataset.pane !== pane;
    if (panel) {
      $inspector.querySelector('.trq-highlight')?.classList.remove('trq-highlight');
      $inspector.dataset.tool = tab;
      $inspector.querySelector('h2').textContent = panels[tab][1];
      if (!$inspector.open) $inspector.showModal();
      if (reveal) $inspector.scrollTop = 0;
    } else if ($inspector.open) $inspector.close();
    handCareers.rank();
    if (stalePanes.has(view.tab)) ({ employees: renderEmployees, keep: renderFire, products: renderProducts, managers: renderManagers, hire: () => renderHire() })[view.tab]();
    renderPicker();
    if (view.mode === 'companies' && ['products', 'managers'].includes(tab)) {
      const companyId = view.item || $shell.querySelector('.trq-detail [data-company-focus]')?.dataset.companyFocus;
      const row = companyId && $inspector.querySelector(`[data-pane="${pane}"] tr [data-id="${CSS.escape(companyId)}"]`)?.closest('tr');
      if (row) {
        row.classList.add('trq-highlight');
        row.scrollIntoView({ block: 'center' });
      }
    }
    if (write) writeState(step && HistoryTrail.next(opens ? 'dialog' : undefined));
  }

  // Closes the comparison: back to the page it was opened over, or, when a
  // link opened it, that page in its place.
  function closePanel() {
    if (!HistoryTrail.climb('dialog')) showTab('overview');
  }

  // Point at the planner's step for an employee on the plan report.
  function focusPlanStep(id) {
    for (const x of document.querySelectorAll('.tr-asg-step.is-focus')) x.classList.remove('is-focus');
    const step = [...document.querySelectorAll('.tr-asg-step[data-emps]')].find(x => x.dataset.emps.split(' ').includes(id));
    if (!step) return;
    step.classList.add('is-focus');
    step.scrollIntoView({ block: 'center' });
  }

  // Select an employee, from the picker or a button elsewhere on the page.
  function selectEmployee(id, tab = view.tab) {
    if (!findEmployee(id)) return;
    keepSpot();
    if (id !== input.pick) { useEmployee(id); liveSync.sync(); }
    showTab(tab, { reveal: true, step: true });
  }
  // From the side list: scroll the page to the top of the work area, where
  // the sticky list sits whole on screen. The list scrolls back by the same
  // amount where it can, so the clicked entry stays under the pointer, then
  // just enough to show the entry in full.
  function selectFromSide(id) {
    if (!findEmployee(id)) return;
    const was = $side.querySelector(`[data-side-emp="${CSS.escape(id)}"]`)?.getBoundingClientRect().top;
    keepSpot();
    if (id !== input.pick) { useEmployee(id); liveSync.sync(); }
    showTab(view.tab, { step: true });
    $inspector.scrollTop = 0;
    const $on = $side.querySelector(`[data-side-emp="${CSS.escape(id)}"]`);
    if (!$on) return;
    if (was !== undefined) $side.scrollTop += $on.getBoundingClientRect().top - was;
    const box = $side.getBoundingClientRect(), r = $on.getBoundingClientRect();
    const visTop = Math.max(box.top, 0), visBottom = Math.min(box.bottom, window.innerHeight);
    if (r.top < visTop) $side.scrollTop -= visTop - r.top + 8;
    else if (r.bottom > visBottom) $side.scrollTop += r.bottom - visBottom + 8;
  }

  // --- Dashboard summary ---
  // Loads the account through this page, so opening it afterwards shows
  // it at once, then resolves to its snapshot().
  async function summary(username, refresh = false) {
    if (!mounted) mount();
    const want = (username || '').trim().toLowerCase();
    if (refresh) await runLoad(username, true);
    // A load already running may be for another account; one more runs ours.
    for (let i = 0; i < 2 && team?.username?.toLowerCase() !== want; i++) await runLoad(username);
    if (team?.username?.toLowerCase() !== want) throw loadError || new Error(`Couldn't load employees for ${username}`);
    await marketLoad;
    return snapshot();
  }

  function mount() {
    drawPlan = EmployeePlanView.mount(document.getElementById('tr-plan-view'), {
      esc: escapeHtml, productIcon, lineup: companyLineup,
      places: {
        leaving: keepSpot,
        push({ mode, item, label, spot }, open) {
          // A profile linked from a comparison takes the comparison's place.
          if (open === 'link' && $inspector.open) showTab('overview', { write: false });
          Object.assign(view, { mode, item });
          writeState(open === 'link' ? { up: { link: 1 }, label } : open === 'tab' ? { spot } : { ...HistoryTrail.next(open), spot });
        },
        replace({ mode, item }) {
          if (view.restore) return;   // a link's place is still to be shown
          Object.assign(view, { mode, item });
          writeState();
        },
        back: open => HistoryTrail.climb(open),
        from: () => onPage() && HistoryTrail.has('link') ? history.state.label : null,
      },
    });
    assignments = EmployeeAssignments.mount(document.getElementById('tr-assignments-body'), {
      getTeam: () => taken.size ? null : team, getMarket: () => market, productName, productIcon,
      companyName: id => { const x = team?.companies.find(c => c.company._id === id); return x ? companyName(x.company) : null; },
      workforceRow, keptValues,
      employeeLink: e => employeeLink({ _id: e.id, name: e.name }),
      awayTag: e => { const x = findEmployee(e.id); return x ? awayTag(x.emp) : ''; },
      companyLink: id => { const x = team?.companies.find(c => c.company._id === id); return x ? companyLink(x.company) : null; },
      async beforeResult(result) {
        const there = { team, market, settings: assignments.cardSettings(), plan: result }, take = await workAhead(there);
        if (team === there.team && market === there.market) take();
      },
      onResult: planned,
      onSettings: () => { renderResult(); renderTeam(); },
    });
    window.addEventListener('hashchange', () => {
      if (onPage()) return;
      if ($inspector.open) $inspector.close();
    });
    // Closed by the browser (Escape, a phone's Back) or by leaving the page.
    $inspector.addEventListener('close', () => {
      if ($inspector.open || view.tab === 'overview') return;
      if (onPage()) closePanel(); else showTab('overview');
    });
    $shell.addEventListener('pointermove', careerHover);
    window.addEventListener('resize', careerResize);
    $shell.addEventListener('pointerleave', careerHover);
    $shell.addEventListener('click', ev => {
      const profile = ev.target.closest('[data-profile]');
      if (profile) {
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
        ev.preventDefault();
        drawPlan.go(profile.dataset.profile, profile.dataset.id, { label: $inspector.open ? panels[view.tab][1] : null });
        return;
      }
      if (ev.target.closest('[data-dismiss]')) { closePanel(); return; }
      const b = ev.target.closest('button'); if (!b) return;
      if (b.dataset.empSort) {
        const key = b.dataset.empSort;
        empView.flip = empView.sort === key && !empView.flip; empView.sort = key;
        saveEmpView(); renderEmployees();
        document.querySelector(`[data-emp-sort="${key}"]`)?.focus();
        return;
      }
      if (b.dataset.goTab) {
        if (b.dataset.goCompany) hire.setCompany(b.dataset.goCompany);
        if (b.dataset.goEmp) selectEmployee(b.dataset.goEmp, b.dataset.goTab);
        else { keepSpot(); showTab(b.dataset.goTab, { reveal: true, step: true }); }
        if (b.dataset.goTab === 'assignments' && b.dataset.goEmp) focusPlanStep(b.dataset.goEmp);
      }
      else if (b.dataset.sideEmp) selectFromSide(b.dataset.sideEmp);
      else if (b.dataset.career !== undefined) handCareers.start();
      else if (b.dataset.careerChart !== undefined) { careerChartOpen = !careerChartOpen; renderResult(); }
      else if (b.dataset.careerCancel !== undefined) handCareers.cancel();
      else if (b.dataset.took !== undefined) takeSlot(+b.dataset.took);
      else if (b.dataset.reload !== undefined && team) { clearToolCache(); runLoad(team.username, true); }
      else if (b.dataset.confirm !== undefined) liveSync.confirm(input.pick);
      else if (b.dataset.step) {
        const list = allEmployees();
        const at = list.findIndex(x => x._id === input.pick);
        selectEmployee(list[(at + +b.dataset.step + list.length) % list.length]._id);
      }
    });
    $roster.addEventListener('change', ev => {
      const k = ev.target.dataset.empView; if (!k) return;
      empView[k] = ev.target.value; if (k === 'sort') empView.flip = false;
      saveEmpView(); renderEmployees();
      document.querySelector(`[data-emp-view="${k}"]`)?.focus();
    });
    $pick.addEventListener('change', ev => { if (ev.target.dataset.pick !== undefined) selectEmployee(ev.target.value); });
    renderFire();

    renderHire();
    renderPicker();
    setInterval(() => {
      if (hire.syncDay()) {
        renderHire();
        if (team) runLoad(team.username);
      }
      updateEnergyTile();
      liveSync.tick();
    }, 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { liveSync.sync(); askAgain(); } });
    window.addEventListener('focus', () => liveSync.sync());
    mounted = true;
  }

  let activation = 0;
  const tool = {
    summary,
    // The account's tool history (cached per account).
    loadToolLog,
    // fn(snapshot) on every Overview redraw (prices, planner), and at once with `now`; returns an unsubscribe.
    watch(fn, now = false) { watchers.add(fn); if (now && team && market) fn(snapshot()); return () => watchers.delete(fn); },
    activate(params, { refresh = false } = {}) {
      if (!mounted) mount();
      const token = ++activation;
      handCareers.next();
      // The router puts the active player in the link when there is one.
      const who = params.get('u') || '';
      const tab = params.get('tab');
      view.tab = Object.hasOwn(panels, tab) ? tab : 'overview';
      const mode = params.get('view');
      view.mode = ['planner', 'train', 'hire', 'employees', 'companies'].includes(mode) ? mode : panels[view.tab]?.[0] || 'planner';
      view.item = params.get('item') || null;
      // Used once: what the player changes here next would be out of date.
      view.spot = history.state?.spot || null;
      if (view.spot) history.replaceState({ ...history.state, spot: { key: view.spot.key } }, '');
      view.restore = true;
      const emp = params.get('emp') || null;
      const shown = () => !who || who.toLowerCase() === team?.username?.toLowerCase();
      // An account still loading (Back pressed meanwhile, or the Dashboard's)
      // may not be this one: look again once it is in.
      if (busy) loading.then(() => { if (token === activation && onPage() && !shown()) tool.activate(params); });
      if (refresh && who || !shown()) { view.emp = emp; runLoad(who, refresh); return; }
      if (!team) return;
      if (emp && emp !== input.pick && findEmployee(emp)) useEmployee(emp);
      const top = view.spot?.top;
      showTab(view.tab);
      if (top && $inspector.open) $inspector.scrollTop = top;
    },
  };
  return tool;
})();
