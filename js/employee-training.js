/*
 *  EMPLOYEE TRAINING  (#training)
 *
 *  Planner, Train, Hire, Employees and Companies share the same list and
 *  detail layout. The hash stores the view and selected directory item.
 *  Older tab and emp links open the corresponding comparison in a dialog.
 *
 *  All rankings come from EmployeeCore (js/employee-core.js), which
 *  prices each card as the production points it adds over the
 *  employee's working life.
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
 *
 *  Access: loading employees is for citizens of The Emerald Accord's member countries
 *  (checkAlliance), like
 *  the Top products. bypass=1 lifts it.
 */
const EmployeeTrainingTool = (() => {
  const EC = EmployeeCore;
  const STAT = { production: 'Production', responsibility: 'Happiness', luck: 'Luck' };
  const STAT_SHORT = { production: 'Prod', responsibility: 'Happiness', luck: 'Luck' };
  // The game shows Responsibility as the lasting happiness it gives (its
  // Personal morale), not as a stat: 3 happiness a point.
  const respHappiness = n => EmployeeModel.CFG.respHappiness * n;
  const statShown = (k, n) => k === 'responsibility' ? respHappiness(n) : n;
  const statGainText = (k, n) => k === 'responsibility' ? `+${respHappiness(n)} happiness` : `+${n} ${STAT[k] || k}`;
  // The rules behind Next actions are the summary's (EmployeeSummary), which the Dashboard's card reads too.
  const { RARITY_NAME, words, todayUtc, objectId, companyIdle, canAct, trainedToday, headcountCap, doneToday, untilReset, plural,
    keepVerdict, harmText, fireWhy, fireOnly, odds, rankText, keepWhy, overDays, runText, affordable, nextPrice, feedCosts, withTool,
    NEW_HIRE_HAPPINESS, candResponsibility, numOrNull, hourlyWage, RARITIES, tierOf, maxStat, candMissing,
    pendingHand, cardTitle, heldOf, CAREER_SEED, CAREER_AUTO } = EmployeeSummary;
  const PRODUCT_NAME = { cocain: 'Pill', coca: 'Mysterious Plant', cookedFish: 'Cooked Fish', heavyAmmo: 'Heavy Ammo', lightAmmo: 'Light Ammo' };
  const productName = code => PRODUCT_NAME[code] || words(code);

  const $calc     = document.getElementById('tr-calc-body');
  const $username = document.getElementById('tr-username');
  const $load     = document.getElementById('tr-load');
  const $recent   = document.getElementById('tr-recent');
  const $shell    = document.getElementById('tr-shell');
  const $hint     = document.getElementById('tr-hint');
  const $inspector = document.getElementById('tr-inspector');
  const $pick     = document.getElementById('tr-pick');
  const $work     = document.getElementById('tr-work');
  const $side     = document.getElementById('tr-side');
  const $empHead  = document.getElementById('tr-emp-head');
  const $roster   = document.getElementById('tr-roster');
  const setStatus = makeStatus(document.getElementById('tr-status'));
  const steps = makeSteps(document.getElementById('tr-steps'));

  const help = (label, content) => sectionHelp(label, content, { className: 'tr-section-help' });

  const profitPricingHelp = '<p>Prices use recent market trades. The buyer pays market tax on top of the price, so a sale keeps its full price. The game uses a slower price average, so its profit figures can differ.</p>';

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
  const view = { tab: 'overview', emp: null, mode: 'planner', item: null, restore: false };
  // The background planner's latest result (EmployeeAssignments onResult).
  let plan = null, lastPlan = null;
  // The planner's result, or while it runs again (or waits to, after a
  // change) its last finished one for the same team and prices.
  const currentPlan = () => plan && !plan.running ? plan : null;
  const planRunning = () => plan?.running;
  const shownPlan = () => currentPlan() || (lastPlan && lastPlan.team === team && lastPlan.market === market ? lastPlan.plan : null);
  // Cards marked as taken since the last load: employee id → { text, rolled }.
  // A recorded choice invalidates advice until the next server snapshot.
  const taken = new Map();
  // The values behind Next actions, and their summary for the Dashboard's
  // card, for the team, prices and plan loaded here (EmployeeSummary).
  const actions = EmployeeSummary.create({
    get team() { return team; },
    get market() { return market; },
    get plan() { return plan; },
    taken,
    cardSettings: () => assignments?.cardSettings(),
    workerFactory: () => plannerWorker(),
    rank: kind => pricingRank(kind),
    rerolls: () => recruit.rerolls,
    onPriced: () => {
      // A dealt hand's careers wait for its prices: they play each card on its plan.
      nextAutoCareer();
      if (movesJob && movesJob.batch.status !== 'pending' && !movesJob.drawn) { movesJob.drawn = true; renderAfter(['recruitResult']); }
      renderAfter({ train: ['result', 'team', 'fire'], keep: ['fire', 'result', 'team'] }[view.tab] || ['team', 'result', 'fire']);
    },
    onKept: () => renderAfter(['team', 'fire', 'side', 'recruit']),
  });
  // `snapshot` is the summary the Dashboard's card shows (EmployeeSummary's header has its shape).
  const { productFor, companyName, actionEmployees, allEmployees, findEmployee, keepSessionOf, plannerSettings, keepSession, modelOf,
    prepareCardPricing, pricingJob, plannedTool, plannedTools, plannedMove, handRows, withQuotes, careerArrangement, careerInputs, handCareer, feedRows, energyValue, dailyActions, energyCurve,
    keepRows, mismatchOf, fitFor, energyNow, energyFull, energyActions, refining, teamTotals, scoutsLeft, handRun, rerollPrices,
    newcomerImpact, priceCandidate, hirePlaces, placements, handVerdict, summary: snapshot } = actions;

  // --- Market: product margins over the PP value ---
  async function loadMarket() {
    return EmployeeSummary.marketOf(await EmployeeTeam.market({ sample: EC.PRICE_TRADES.sample }));
  }
  let marketPending = false;
  function refreshMarket() {
    if (marketPending) return marketLoad;
    marketPending = true;
    marketLoad = loadMarket()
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
  function traitHelp(code, label = traitName(code), extra = '') {
    return sectionHelp(label, `${escapeHtml(traitDescription(code))}${extra ? ` ${escapeHtml(extra)}` : ''}`, { text: true, className: 'tr-trait-help' });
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
  const companyLabelHtml = company => `${escapeHtml(companyName(company))} · ${productIcon(company.itemCode)}`;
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
    // Card faces: wage (Negotiation) and training potential (Second wind).
    wage: 'M12 5C7.031 5 2 6.546 2 9.5S7.031 14 12 14c4.97 0 10-1.546 10-4.5S16.97 5 12 5zm-5 9.938v3c1.237.299 2.605.482 4 .541v-3a21.166 21.166 0 0 1-4-.541zm6 .54v3a20.994 20.994 0 0 0 4-.541v-3a20.994 20.994 0 0 1-4 .541zm6-1.181v3c1.801-.755 3-1.857 3-3.297v-3c0 1.44-1.199 2.542-3 3.297zm-14 3v-3C3.2 13.542 2 12.439 2 11v3c0 1.439 1.2 2.542 3 3.297z',
    potential: 'M21.33,12.91C21.42,14.46 20.71,15.95 19.44,16.86L20.21,18.35C20.44,18.8 20.47,19.33 20.27,19.8C20.08,20.27 19.69,20.64 19.21,20.8L18.42,21.05C18.25,21.11 18.06,21.14 17.88,21.14C17.37,21.14 16.89,20.91 16.56,20.5L14.44,18C13.55,17.85 12.71,17.47 12,16.9C11.5,17.05 11,17.13 10.5,17.13C9.62,17.13 8.74,16.86 8,16.34C7.47,16.5 6.93,16.57 6.38,16.56C5.59,16.57 4.81,16.41 4.08,16.11C2.65,15.47 1.7,14.07 1.65,12.5C1.57,11.78 1.69,11.05 2,10.39C1.71,9.64 1.68,8.82 1.93,8.06C2.3,7.11 3,6.32 3.87,5.82C4.45,4.13 6.08,3 7.87,3.12C9.47,1.62 11.92,1.46 13.7,2.75C14.12,2.64 14.56,2.58 15,2.58C16.36,2.55 17.65,3.15 18.5,4.22C20.54,4.75 22,6.57 22.08,8.69C22.13,9.8 21.83,10.89 21.22,11.82C21.29,12.18 21.33,12.54 21.33,12.91M16.33,11.5C16.9,11.57 17.35,12 17.35,12.57A1,1 0 0,1 16.35,13.57H15.72C15.4,14.47 14.84,15.26 14.1,15.86C14.35,15.95 14.61,16 14.87,16.07C20,16 19.4,12.87 19.4,12.82C19.34,11.39 18.14,10.27 16.71,10.33A1,1 0 0,1 15.71,9.33A1,1 0 0,1 16.71,8.33C17.94,8.36 19.12,8.82 20.04,9.63C20.09,9.34 20.12,9.04 20.12,8.74C20.06,7.5 19.5,6.42 17.25,6.21C16,3.25 12.85,4.89 12.85,5.81V5.81C12.82,6.04 13.06,6.53 13.1,6.56A1,1 0 0,1 14.1,7.56C14.1,8.11 13.65,8.56 13.1,8.56V8.56C12.57,8.54 12.07,8.34 11.67,8C11.19,8.31 10.64,8.5 10.07,8.56V8.56C9.5,8.61 9.03,8.21 9,7.66C8.92,7.1 9.33,6.61 9.88,6.56C10.04,6.54 10.82,6.42 10.82,5.79V5.79C10.82,5.13 11.07,4.5 11.5,4C10.58,3.75 9.59,4.08 8.59,5.29C6.75,5 6,5.25 5.45,7.2C4.5,7.67 4,8 3.78,9C4.86,8.78 5.97,8.87 7,9.25C7.5,9.44 7.78,10 7.59,10.54C7.4,11.06 6.82,11.32 6.3,11.13C5.57,10.81 4.75,10.79 4,11.07C3.68,11.34 3.68,11.9 3.68,12.34C3.68,13.08 4.05,13.77 4.68,14.17C5.21,14.44 5.8,14.58 6.39,14.57C6.24,14.31 6.11,14.04 6,13.76C5.81,13.22 6.1,12.63 6.64,12.44C7.18,12.25 7.77,12.54 7.96,13.08C8.36,14.22 9.38,15 10.58,15.13C11.95,15.06 13.17,14.25 13.77,13C14,11.62 15.11,11.5 16.33,11.5M18.33,18.97L17.71,17.67L17,17.83L18,19.08L18.33,18.97M13.68,10.36C13.7,9.83 13.3,9.38 12.77,9.33C12.06,9.29 11.37,9.53 10.84,10C10.27,10.58 9.97,11.38 10,12.19A1,1 0 0,0 11,13.19C11.57,13.19 12,12.74 12,12.19C12,11.92 12.07,11.65 12.23,11.43C12.35,11.33 12.5,11.28 12.66,11.28C13.21,11.31 13.68,10.9 13.68,10.36Z',
  };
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
  function traitBadge(code, size = 30) {
    const [colour, icon] = EMPLOYEE_TRAIT_ICONS[code] || ['gray', GAME_ICON.question];
    const [shape, body, ink] = BADGE_COLOUR[colour];
    const d = BADGE_SHAPE[shape], edge = 200 / size, grad = `tr-badge-${colour}`, iconBox = 100 * (size > 24 ? 16 : 12) / size;
    const name = code ? escapeHtml(traitName(code)) : 'Random trait';
    return `<svg class="tr-trait-badge" width="${size}" height="${size}" viewBox="0 0 100 100" role="img" aria-label="${name}"><title>${name}</title>
      <linearGradient id="${grad}" gradientUnits="userSpaceOnUse" x1="0" y1="100" x2="100" y2="0"><stop offset="0" stop-color="${body}"/><stop offset="1" stop-color="#121C1E"/></linearGradient>
      <path d="${d}" fill="#090E0F" stroke="#090E0F" stroke-width="${edge}" transform="translate(0 ${100 / size})"/><path d="${d}" fill="#090E0F" stroke="#090E0F" stroke-width="${edge}"/><path d="${d}" fill="url(#${grad})"/>
      <svg x="${50 - iconBox / 2}" y="${50 - iconBox / 2}" width="${iconBox}" height="${iconBox}" viewBox="0 0 24 24"><path d="${icon}" fill="${ink}"/></svg></svg>`;
  }

  const coworkerName = id => findEmployee(id)?.emp.name || 'a coworker';
  const longShotPct = (subject = employee()) => Math.round(100 * EC.longShotChance(subject));
  function effectText(c, subject) {
    if (c.card === 'reroll') return 'new hand';
    if (c.card === 'drill') return statGainText(c.stat, c.delta);
    if (c.card === 'cram') return `${statGainText(c.stat, c.delta)}, −1 training potential`;
    if (c.card === 'doubleDown') return 'next hand is never Common';
    if (c.card === 'longShot') return `${statGainText(c.stat, c.delta)} on a ${longShotPct(subject)}% chance`;
    if (c.card === 'healthKick') return `−${c.delta} year of age`;
    if (c.card === 'retrain') return `${c.delta} points from ${STAT_SHORT[c.stat]} to ${STAT_SHORT[c.to]}`;
    if (c.card === 'cutCorners') return `${statGainText(c.stat, c.delta)} and ${c.code ? traitName(c.code) : 'a bad trait'}`;
    if (c.card === 'studyBuddy') return `${statGainText(c.stat, c.delta)}, also on ${coworkerName(c.coworker)}`;
    if (c.card === 'longContract') return `−${c.drop} pay multiplier, locked in for ${EmployeeModel.CFG.cards.longContractDays} days`;
    if (c.card === 'negotiation') return `−${Math.round(c.drop * 100)}% wage expectation`;
    if (c.card === 'secondWind') return `+${c.gain} training potential`;
    if (c.card === 'habit' || c.card === 'rehab') return c.code ? traitName(c.code) : 'pick the trait';
    if (c.card === 'habitPair') return (c.codes || []).map(traitName).join(' + ') || 'pick the traits';
    if (c.card === 'mentoring') return c.code && c.to ? `${traitName(c.code)} → ${traitName(c.to)}` : 'moves a trait one step up its ladder';
    if (c.card === 'rehabAll') return 'removes every negative trait';
    return `a random trait, good or bad, and +${EmployeeModel.CFG.wildCardStatGain} to a random stat`;
  }

  // The card in a hand slot, with its trait(s) chosen.
  const slotCard = slot => EmployeeSummary.slotCard(slot, input.hand.rarity, input);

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
  // A disabled company's employees don't work, age, train or get paid there.
  const empProfit = (emp, entry, p) => companyIdle(emp, entry) ? 0 : p && emp.estimate ? emp.estimate.production * p.perPP - emp.wage : null;
  const DISABLED_BADGE = '<span class="tr-badge tr-badge-mismatch" title="Its employees don\'t work, age, train or get paid there">Disabled</span>';
  const disabledTag = company => company.disabledAt ? ` ${DISABLED_BADGE}` : '';
  // Train and Keep or replace, for an employee of a disabled company.
  const idleNote = ({ emp, entry }, what) => `<p class="tr-muted">${escapeHtml(emp.name)}'s company, ${companyLinkHtml(entry.company)}, is disabled, so they don't work, age, train or get paid there. ${what} once they're in a working company. The <button type="button" class="tr-link" data-go-tab="assignments">Assignments</button> tab plans moves out of a disabled company.</p>`;
  function renderPicker() {
    $work.hidden = $pick.hidden = !EMP_TABS.includes(view.tab) || !team;
    if ($pick.hidden) return;
    renderSide();
    renderEmpHead();
    const options = team.companies.filter(x => x.employees.length).map(({ company, employees }) =>
      `<optgroup label="${escapeHtml(companyLabel(company))}${company.disabledAt ? ' · disabled' : ''}">${employees.map(emp => {
        const left = (emp.potentialMax || 0) - (emp.potential || 0);
        const notes = [`Prod ${emp.base?.production ?? '?'}`, `${left} left`,
          ...(pendingHand(emp) ? ['hand waiting'] : trainedToday(emp) ? ['trained'] : [])];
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
    const key = [keepSession(), findEmployee(input.pick).emp, energyCurve()];
    if (!key.every((k, i) => k === selectedMemo.key[i])) selectedMemo = { key, model: modelOf(key[1], { energy: key[2] }) };
    return selectedMemo.model;
  }
  const employee = () => selectedModel().employee;
  const context = () => selectedModel().context;

  const fmtPP = v => Math.abs(v) >= 10 ? Math.round(v).toLocaleString() : v.toFixed(1);
  const signedPP = v => `${v < 0 ? '−' : ''}${fmtPP(Math.abs(v))}`;
  const moneyOf = v => {
    if (!market?.ppValue) return null;
    const m = v * market.ppValue;
    return `${m < 0 ? '−' : ''}${Math.abs(m).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} money`;
  };
  const ARG_SHORT = { production: 'Prod', responsibility: 'Happiness', luck: 'Luck', match: 'its product', other: 'other good' };

  let lastPriced = null;

  // Handy and Improviser hang on holding a tool.
  const TOOL_TRAITS = ['handy', 'improviser'];
  // What the workers take first follows the open tab: on Train, the hand
  // on screen, the keep step, then the other hands; elsewhere, the energy
  // feed behind Next actions comes first, then the keep step (whose last
  // pass waits for the feed).
  const pricingRank = kind => (view.tab === 'train' ? { selected: 0, keep: 1, hands: 2, feed: 3 } : { feed: 0, keep: 1, selected: 2, hands: 3 })[kind];
  let selectedKey = null;
  function rankPricing() {
    const cardPricer = actions.pricer;
    if (!cardPricer) return;
    actions.rankValues();
    for (const key of prefetchKeys) if (key !== selectedKey) cardPricer.reprioritize(key, pricingRank('hands'));
    if (selectedKey) cardPricer.reprioritize(selectedKey, pricingRank('selected'));
  }
  function selectedPricing(cards, kind) {
    const pricer = prepareCardPricing();
    const found = findEmployee(input.pick);
    if (taken.get(found.emp._id)?.rolled.length) return { status: 'fallback', reason: 'Reload to see how the card you took turned out.' };
    if (input.hand?.missing) return { status: 'fallback', reason: 'The hand has a card this tool doesn\'t know. Reload to fetch it again.' };
    if (!cards.length) return { status: 'fallback', reason: 'No hand dealt.' };
    const job = pricingJob(found.emp, cards);
    // The hand left behind goes back in line with the others (or last).
    if (selectedKey && selectedKey !== JSON.stringify([kind, job])) pricer.reprioritize(selectedKey, prefetchKeys.includes(selectedKey) ? pricingRank('hands') : 9);
    selectedKey = JSON.stringify([kind, job]);
    const batch = pricer.request(selectedKey, [job], pricingRank('selected'));
    prefetchHands();
    return batch;
  }
  // Every other dealt hand, queued behind the selected one in training
  // order, so stepping through employees finds their choice already made.
  // The batch keys match selectedPricing's, which then reuses them.
  let prefetched = null, prefetchKeys = [];
  const handPreviews = new Map();
  function prefetchHands() {
    // Hands queued for an older plan would be priced without its tools.
    if (plan?.running && actions.pricer) {
      for (const key of prefetchKeys) if (key !== selectedKey) actions.pricer.cancel(key);
      prefetchKeys = []; prefetched = null;
      handPreviews.clear();
    }
    // Without prices nothing can be priced (and there are no contexts).
    // Careers wait for the plan too: they are played out where it puts people.
    if (!team || !market?.ppValue || taken.size || plan?.running) { stopAutoCareers(); return; }
    const pricer = prepareCardPricing();
    const revision = JSON.stringify([actions.revision, pricer.generation, plannedTools(), [...taken.keys()], careerArrangement()]);
    if (prefetched === revision) return;
    prefetched = revision;
    handPreviews.clear();
    const order = new Map(feedRows().filter(r => r.kind === 'train').map((r, i) => [r.emp._id, i]));
    const saved = input, keys = [], careers = [];
    try {
      for (const { emp, entry } of actionEmployees()
        .sort((a, b) => (order.get(a.emp._id) ?? Infinity) - (order.get(b.emp._id) ?? Infinity))) {
        if (taken.has(emp._id)) continue;
        input = { ...inputsFor(emp, entry), pick: emp._id, hand: pendingHand(emp) };
        if (!input.hand || input.hand.missing) continue;
        const job = pricingJob(emp, input.hand.slots.map(slotCard).filter(Boolean));
        keys.push(JSON.stringify(['hand', job]));
        const batch = pricer.request(keys.at(-1), [job], pricingRank('hands'));
        const revision = careerRevision();
        handPreviews.set(emp._id, { batch, revision });
        careers.push({ revision, subjectId: emp._id, emp, dealt: input.hand, batch, hand: input.hand.slots.map(slotCard) });
      }
    } finally { input = saved; }
    // The hand on screen first.
    queueAutoCareers(careers.sort((a, b) => (b.subjectId === saved.pick) - (a.subjectId === saved.pick)));
    // Hands priced for an older plan are dropped.
    for (const key of prefetchKeys) if (!keys.includes(key)) pricer.cancel(key);
    prefetchKeys = keys;
  }
  function pricingLabel(batch, group = batch.result?.groups[0]) {
    if (batch.status === 'pending') return 'Recalculating with employee moves. Until it finishes, values assume everyone stays where they are, so the pick may change.';
    if (batch.status === 'fallback') return `Values assume everyone stays where they are. ${batch.reason}`;
    return `Values cover your workforce's next ${group.horizon} days and allow for moving employees and tools. The planner tried ${group.coverage.tested} of ${group.coverage.total} nearby arrangements. Plan without the card: ${group.baseline.description}. It counts no future hires. Second Wind and Luck include future trainings at today's card values. ${energyText()} ${group.warnings.join(' ')}`;
  }
  function quoteDetail(q) {
    if (q.value === null) return q.note || 'Not priced.';
    const plans = q.outcomes.length ? [...new Set(q.outcomes.map(o => o.plan.description))].join(' / ') : q.plan.description;
    return `${signedPP(q.stay)} PP with everyone where they are, ${signedPP(q.value)} PP with the planned moves, ${signedPP(q.value - q.stay)} of it from the moves. Plan: ${plans}. ${q.leftOut ? `Leaves out ${traitName(q.leftOut)}. ` : ''}${q.note || (q.forecast ? 'Includes a forecast of future training.' : '')}`;
  }

  function blockedText(blocks) {
    if (!blocks?.length) return '';
    const list = blocks.map(b => `${escapeHtml(traitName(b.code))} (~${fmtPP(b.value)} PP)`);
    const names = list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0];
    return `<div class="tr-gc-note tr-warn" title="These habits conflict with a trait this card gives, so no later training can offer them. The values are what each would be worth to ${escapeHtml(input.who)} as a habit now. The card value above leaves this out; the career simulation below counts it.">Blocks ${names} in future hands</div>`;
  }

  // Why Recruiter adds nothing for the selected employee: where they work,
  // or (`planned`) only in the plan around the card, which may move them
  // and counts no seat that opens after a fixed horizon. A seat counts
  // where no other Recruiter's scout goes to it already.
  function recruiterIdleText(pair, planned = false) {
    const horizon = assignments?.cardSettings().horizon;
    const seat = when => `no seat opens in your companies ${when} that your other Recruiters don't scout already`;
    const why = planned ? seat(horizon && horizon !== 'career' ? `within the planner's horizon of ${horizon} days` : `before ${input.who} retires once the plan's moves are made`)
      : findEmployee(input.pick)?.entry.company.disabledAt ? 'the company is disabled' : seat(`before ${input.who} retires`);
    return pair ? `Recruiter adds nothing, because ${why}` : why[0].toUpperCase() + why.slice(1);
  }

  // Each slot's card with its value and, for traits rolled on gain, the
  // outcomes (EmployeeSummary's handRows), then the pricer's values with
  // the plan's moves and tools.
  function pricedHand(e, ctx) {
    const rows = handRows(findEmployee(input.pick).emp, input.hand, { model: { employee: e, context: ctx }, held: input });
    const cards = rows.map(x => x.c);
    const batch = selectedPricing(cards, 'hand');
    // While a newer valuation of this same hand runs (the assignment plan
    // landed and moved tools), the last one stays on screen, so the cards
    // and the pick don't flick back to current-company values.
    const handKey = JSON.stringify([actions.revision, input.pick, cards]);
    if (batch.status === 'done') lastPriced = { key: handKey, batch };
    const shown = batch.status === 'pending' && lastPriced?.key === handKey ? lastPriced.batch : batch;
    withQuotes(rows, batch, shown);
    if (shown.status === 'done') rows.forEach((row, i) => { row.detail = quoteDetail(shown.result.groups[0].quotes[i]); });
    rows.scope = pricingLabel(shown);
    return rows;
  }

  const POLARITY_NAME = { negative: 'Bad', mixed: 'Mixed', positive: 'Good' };
  const rollName = arg => ARG_SHORT[arg] || POLARITY_NAME[arg] || (EC.TRAIT[arg] ? traitName(arg) : arg);
  // A card's outcomes merged by what was rolled (a Wild card lists each
  // trait once per stat), with each group's average value.
  function rollGroups(outcomes) {
    const groups = new Map();
    for (const o of outcomes) {
      const g = groups.get(o.arg) || { arg: o.arg, p: 0, sum: 0 };
      g.p += o.p; g.sum += o.p * o.value;
      groups.set(o.arg, g);
    }
    return [...groups.values()].map(g => ({ arg: g.arg, p: g.p, value: g.sum / g.p }));
  }
  // A Wild card's outcomes merged by whether the trait is bad, mixed or good.
  const polarityGroups = spread => rollGroups(spread.map(o => ({ ...o, arg: EC.TRAIT[o.arg]?.polarity })))
    .sort((a, b) => Object.keys(POLARITY_NAME).indexOf(a.arg) - Object.keys(POLARITY_NAME).indexOf(b.arg));
  // Up to this many rolls are listed on a card; more show as a range.
  const ROLLS_LISTED = 4;

  // A card as the verdict names it.
  const cardName = c => c.card === 'wildCard' ? 'Wild card' : `${cardTitle(c)} (${effectText(c)})`;
  // The company a Long contract's value moves the selected employee to, or
  // null (EmployeeSummary's): where the careers played them for a careers'
  // figure `f`, where its quote plans them otherwise.
  const contractMove = (x, f = null) => EmployeeSummary.contractMove(x, input.pick, team, f);
  // Why a careers' figure counts a plan of the card's own: the moves it
  // makes, less what they cost the rest of the team.
  function planTagText(x) {
    const moves = (x.outcomes?.length > 1 ? x.outcomes : [x]).map(o => o.plan?.description).filter(d => d && !d.startsWith('stay'));
    const which = x.outcomes?.length > 1 ? `the moves the trait it gives calls for (${[...new Set(moves)].join(' / ')})` : `these moves: ${moves[0]}`;
    return `Taking this card changes the assignment plan. This figure plays the careers with ${which}, made today, less what they cost the rest of your team. Without the moves it is worth less.`;
  }
  // The Long contract card's note when its value counts that move.
  function contractMoveText(to) {
    const who = escapeHtml(input.who), where = escapeHtml(companyName(to)), days = EmployeeModel.CFG.cards.longContractDays;
    return `<div class="tr-gc-note tr-warn" title="This value counts ${who} working at ${where} from today. Move them before taking the card: once it's taken, they can't be moved or fired for ${days} days. The game lets you move an employee while their hand waits.">Counts moving ${who} to ${where} first: a Long contract locks them in for ${days} days</div>`;
  }
  // The card to take (EmployeeSummary.handPick: each card's figure, the
  // careers' once they are in), or a line saying why there's none yet. It
  // also says when the pick is a gamble against a sure card, what a pair's
  // value leaves out, and which cards it left out because they can't be priced.
  function verdict(hand) {
    const pick = EmployeeSummary.handPick(hand, currentCareer);
    if (!pick.best) return { pick, best: null, html: pick.none ? '<p class="tr-calc-sub">None of these cards can be priced. Pick by the traits.</p>' : '' };
    const { best, next, gamble, unpriced } = pick;
    const notes = [];
    // The outcomes are compared price to price: the careers give a card's average alone.
    if (gamble) notes.push(`${escapeHtml(cardName(best.c))} has the highest average, but it's a gamble: by price, ${Math.round(100 * gamble.worse)}% of its outcomes are worth less than ${escapeHtml(cardName(next.c))}.`);
    const names = [...new Set(unpriced.map(traitName))];
    if (names.length) notes.push(`Its outcomes include ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]}, which count as zero because this tool can't price their effects.`);
    for (const x of pick.leftOut) {
      const kept = x.c.codes.find(code => code !== x.leftOut), effect = EC.TRAIT[x.leftOut]?.when;
      notes.push(`${escapeHtml(cardName(x.c))} counts only ${escapeHtml(traitName(kept))}. ${escapeHtml(traitName(x.leftOut))}${effect ? ` (${escapeHtml(effect)})` : ''} would add to that${x === best ? '' : ', so weigh it yourself if the cards are close'}.`);
    }
    if (best.c.card === 'longContract') {
      const to = contractMove(best, pick.figures.get(best)), days = EmployeeModel.CFG.cards.longContractDays;
      notes.push(to ? `Move ${escapeHtml(input.who)} to ${escapeHtml(companyName(to))}, then take ${escapeHtml(cardName(best.c))}: once it's taken they can't be moved or fired for ${days} days.`
        : `${escapeHtml(cardName(best.c))} keeps them where they are: they can't be moved or fired for ${days} days.`);
    }
    // The careers ran and no card changed anything in them: they can't rank the hand.
    if (pick.unseen) notes.push(`The careers find that none of these cards changes anything for ${escapeHtml(input.who)} where the plan puts them, so they can't rank them: the figures are prices.`);
    for (const x of pick.unpricedRows) {
      notes.push(`${escapeHtml(cardName(x.c))} is left out. ${escapeHtml((x.note || 'This tool can\'t price it').replace(/\.$/, ''))}. Weigh it yourself.`);
    }
    return { pick, best, html: notes.map(n => `<p class="tr-calc-sub tr-verdict-note">${n}</p>`).join('') };
  }

  // A card's face as the game draws it: a big hero icon with the gain beside
  // it, then a caption and the before → after line.
  const heroIcon = (name, cls) => `<span class="tr-gc-hero-icon ${cls}">${gameIcon(name)}</span>`;
  const crossed = html => `<span class="tr-gc-crossed">${html}</span>`;
  const beforeAfter = (a, b) => `<div class="tr-gc-change">${a}${gameIcon('arrow', 'tr-gc-arrow')}${b}</div>`;
  const finite = v => v !== '' && v != null && Number.isFinite(+v);
  function cardFace(c) {
    const face = (hero, caption, { gain = '', detail = '' } = {}) => `<div class="tr-gc-hero">${hero}${gain ? `<span class="tr-gc-gain">${gain}</span>` : ''}</div>
      <div class="tr-gc-divider"><i></i></div>
      <div class="tr-gc-caption">${caption}</div>${detail ? `<div class="tr-gc-detail">${detail}</div>` : ''}`;
    if (c.card === 'reroll') return face(heroIcon('reroll', 'tr-tier'), 'New hand', { detail: 'Rolls the rarity again. Uses no energy or potential.' });
    if (c.card === 'drill') {
      const stat = v => `<span class="tr-stat-${c.stat}">${gameIcon(c.stat)}${v}</span>`;
      const gain = n => `<span class="tr-stat-${c.stat}">+${n}</span>`;
      if (c.stat === 'responsibility') {
        // The game shows the employee's happiness now and after, capped at 100.
        const now = finite(input.happiness) ? Math.round(+input.happiness) : null;
        return face(heroIcon('responsibility', 'tr-stat-responsibility'), 'Happiness', { gain: gain(respHappiness(c.delta)),
          detail: now == null ? '' : beforeAfter(stat(now), stat(Math.min(100, now + respHappiness(c.delta)))) });
      }
      const now = c.stat === 'production' ? input.production + (input.traitProduction || 0) + input.extraProduction : input[c.stat];
      return face(heroIcon(c.stat, `tr-stat-${c.stat}`), STAT[c.stat], { gain: gain(c.delta),
        detail: Number.isFinite(now) ? beforeAfter(stat(now), stat(now + c.delta)) : '' });
    }
    if (c.card === 'negotiation') {
      const emp = findEmployee(input.pick)?.emp;
      const after = Number.isFinite(emp?.wage) ? EC.cardOutcomes({ ...employee(), wage: emp.wage }, c)[0]?.employee.wage : null;
      const wage = n => `<span class="tr-gc-wage">${gameIcon('wage')}${n.toFixed(4)}</span>`;
      return face(heroIcon('wage', 'tr-gc-good'), 'Expected wage', { gain: `<span class="tr-gc-good">−${Math.round(c.drop * 100)}%</span>`,
        detail: Number.isFinite(after) ? beforeAfter(wage(emp.wage), wage(after)) : '' });
    }
    if (c.card === 'secondWind') {
      const emp = findEmployee(input.pick)?.emp;
      const pot = max => `<span class="tr-gc-pot">${gameIcon('potential')}${emp.potential || 0}/${max}</span>`;
      return face(heroIcon('potential', 'tr-gc-grey'), 'Training potential', { gain: `<span class="tr-gc-grey">+${c.gain}</span>`,
        detail: Number.isFinite(emp?.potentialMax) ? beforeAfter(pot(emp.potentialMax), pot(emp.potentialMax + c.gain)) : '' });
    }
    if (['cram', 'longShot', 'cutCorners', 'studyBuddy'].includes(c.card)) {
      const shown = statShown(c.stat, c.delta);
      const gain = `<span class="tr-stat-${c.stat}">+${shown}</span>`;
      const detail = { cram: 'One training session less', longShot: `${longShotPct()}% chance, nothing on a miss`,
        cutCorners: c.code ? `${traitBadge(c.code, 20)} ${escapeHtml(traitName(c.code))}` : 'and a bad trait',
        studyBuddy: `+${shown} for ${escapeHtml(coworkerName(c.coworker))} too` }[c.card];
      return face(heroIcon(c.stat, `tr-stat-${c.stat}`), STAT[c.stat], { gain, detail });
    }
    if (c.card === 'retrain') return face(`${heroIcon(c.stat, `tr-stat-${c.stat}`)}${gameIcon('arrow', 'tr-gc-arrow')}${heroIcon(c.to, `tr-stat-${c.to}`)}`,
      `${STAT[c.stat]} to ${STAT[c.to]}`, { detail: `${c.delta} points move` });
    if (c.card === 'healthKick') {
      const emp = findEmployee(input.pick)?.emp;
      return face(heroIcon('potential', 'tr-gc-grey'), 'One year younger', { gain: `<span class="tr-gc-good">−${c.delta}</span>`,
        detail: Number.isFinite(emp?.age) ? `Age ${emp.age} → ${emp.age - c.delta}, a day more before retiring` : '' });
    }
    if (c.card === 'doubleDown') return face(heroIcon('reroll', 'tr-tier'), 'Next hand is never Common', { detail: 'Nothing now' });
    if (c.card === 'longContract') {
      const emp = findEmployee(input.pick)?.emp;
      const after = Number.isFinite(emp?.wage) ? EC.cardOutcomes({ ...employee(), wage: emp.wage }, c)[0]?.employee.wage : null;
      const wage = n => `<span class="tr-gc-wage">${gameIcon('wage')}${n.toFixed(4)}</span>`;
      return face(heroIcon('wage', 'tr-gc-good'), `Locked in for ${EmployeeModel.CFG.cards.longContractDays} days`, { gain: `<span class="tr-gc-good">−${c.drop}</span>`,
        detail: Number.isFinite(after) ? beforeAfter(wage(emp.wage), wage(after)) : '' });
    }
    if (c.card === 'mentoring') return c.code && c.to
      ? face(`<span class="tr-gc-from">${traitBadge(c.code, 20)}</span>${gameIcon('arrow', 'tr-gc-arrow')}${traitBadge(c.to)}`, escapeHtml(traitName(c.to)))
      : face(heroIcon('mentoring', 'tr-tier'), 'Moves a trait one step up its ladder');
    if (c.card === 'wildCard') {
      const risk = EC.wildCardRisk(input.traits.map(t => t.code), input.gender);
      return face(traitBadge(null), `Random trait, +${EmployeeModel.CFG.wildCardStatGain} to a random stat`, { detail: risk == null ? '' : `${Math.round(100 * risk)}% chance of a bad trait` });
    }
    if (c.card === 'rehab') return face(crossed(traitBadge(c.code)), c.code ? `Remove ${escapeHtml(traitName(c.code))}` : 'Remove a bad trait');
    if (c.card === 'rehabAll') return face(crossed(traitBadge(null)), 'Remove every bad trait');
    if (c.card === 'habitPair') return face((c.codes || []).length ? c.codes.map(code => traitBadge(code)).join('') : traitBadge(null) + traitBadge(null), (c.codes || []).length ? c.codes.map(code => escapeHtml(traitName(code))).join(' and ') : 'Two new traits');
    return face(traitBadge(c.code), c.code ? escapeHtml(traitName(c.code)) : 'A new trait');
  }

  function cardWage(c) {
    if (!(c.card === 'drill' && c.stat === 'production')) return '';
    const emp = findEmployee(input.pick)?.emp;
    if (!Number.isFinite(emp?.wage)) return '';
    const e = { ...employee(), wage: emp.wage };
    const after = EC.cardOutcomes(e, c)[0]?.employee.wage;
    if (!Number.isFinite(after)) return '';
    const wage = n => n.toFixed(4);
    return `<div class="tr-gc-note">Wage /h: ${wage(emp.wage)} → ${wage(after)}</div>`;
  }

  // The card's daily profit as the game shows it (today, at the game's own
  // prices), or '' when the game shows none or its prices haven't loaded.
  function gameDailyText(c) {
    const wage = findEmployee(input.pick)?.emp?.wage;
    const v = EC.gameDailyProfit({ ...employee(), ...(Number.isFinite(wage) ? { wage } : {}) }, c, context(), market?.gameMargin?.[input.product], market?.ppValue);
    // The game shows two decimals and hides a change that rounds to nothing.
    if (v == null || Math.abs(v) < 0.005) return '';
    return `<div class="tr-gc-note" title="The daily profit the game shows on this card: today's extra output at the game's own price, minus the wage change, over 24 hours. The game's price is a slow average, so it can differ from the market price the value above uses. That value also counts specialization growth, aging, coworkers and future trainings.">Game: ${v < 0 ? '−' : '+'}₿${Math.abs(v).toLocaleString('en', { maximumFractionDigits: 3 })}/day</div>`;
  }

  // A card value as average profit per day over the employee's working days, or
  // null before market prices load.
  function perDayText(value, days) {
    if (!(market?.ppValue > 0) || !(days > 0)) return null;
    const v = value * market.ppValue / days;
    return `${v < 0 ? '−' : '+'}₿${Math.abs(v).toLocaleString('en', { maximumFractionDigits: 3 })}/day`;
  }

  // Long shot's hit: the model deals the hit first and the miss after,
  // whatever each is worth (a hit can be worth less than a miss). Null for
  // another card or before the quotes are in.
  const longShotHit = x => x.c.card === 'longShot' ? x.outcomes[0] || null : null;

  // The hand as the game shows it, with each card's figure as a footer
  // (verdict's pick: the careers' figure once they are in, the price until
  // then, muted while they run). The bars share one scale, with a tick at
  // zero; the whisker is a careers figure's 95% sampling range.
  function handCards(hand, pick, running) {
    if (!hand.length) return '';
    const figures = pick.figures || new Map(), best = pick.best, closes = pick.closes || [];
    const ends = [0, ...[...figures.values()].flatMap(f => [f.value - (f.ci || 0), f.value + (f.ci || 0)])];
    const lo = Math.min(...ends), hi = Math.max(...ends);
    const at = v => hi > lo ? (v - lo) / (hi - lo) * 100 : 0;
    const pct = v => `${at(v).toFixed(2)}%`;
    return `<div class="tr-hand-view" style="--tier: var(--tr-${input.hand.rarity})">${hand.map(x => {
      const f = figures.get(x) || null;
      const isBest = x === best, isClose = closes.includes(x);
      const daily = f ? perDayText(f.value, hand.days) : null;
      const leftOut = x.leftOut ? `${escapeHtml(traitName(x.leftOut))} not counted` : '';
      // A lone Recruiter card can be worth something after a move, or
      // nothing only in the plan around it.
      const idle = x.idle ? (x.c.card === 'habitPair' || x.value === 0 ? escapeHtml(recruiterIdleText(x.c.card === 'habitPair')) : '')
        : x.c.code === 'recruiter' && x.value === 0 ? escapeHtml(recruiterIdleText(false, true)) : '';
      // A Long contract's move, where its figure counts it.
      const moveTo = f && (!f.careers || f.onPlan) ? contractMove(x, f.careers ? f : null) : null;
      const groups = x.c.card === 'wildCard' && x.spread?.length ? polarityGroups(x.spread) : rollGroups(x.outcomes);
      const rolled = (x.outcomes.length || x.spread?.length || 0) > 1;
      // A random card's odds; what each outcome is worth stays in the figure.
      const hit = longShotHit(x);
      const odds = hit ? `<div class="tr-split"><span class="tr-arg-${x.c.stat}" style="flex:${hit.p}">${Math.round(hit.p * 100)}%</span><span class="tr-arg-other" style="flex:${1 - hit.p}">miss</span></div>`
        : rolled && groups.length > 1 ? `<div class="tr-split">${groups.map(g =>
        `<span class="tr-arg-${g.arg}" style="flex:${g.p}" title="${escapeHtml(`${rollName(g.arg)}: ${Math.round(g.p * 100)}% chance`)}">${g.p >= 0.2 ? `${Math.round(g.p * 100)}%` : ''}</span>`).join('')}</div>
        ${x.c.card === 'wildCard' || groups.length > ROLLS_LISTED ? '' : `<div class="tr-gc-note">${groups.map(g => `${escapeHtml(rollName(g.arg))} ${Math.round(g.p * 100)}%`).join(' · ')}</div>`}` : '';
      const title = !f ? '' : f.careers
        ? `Average over ${pick.careers.toLocaleString()} careers against taking nothing${f.ci == null ? '' : `; 95% sampling range ${signedPP(f.value - f.ci)} to ${signedPP(f.value + f.ci)} PP`}.`
        : `${x.detail ? `${x.detail} ` : ''}The price: today's change over the working days left. ${f.priceKept
          ? 'Reroll keeps it: each card of a new hand would be played with its own moves, which the careers can\'t do.'
          : f.unseen ? `The careers found that no card of this hand changes anything for ${input.who} where the plan puts them, so the price stands.`
          : 'The careers\' figure replaces it once they are in.'}`;
      const range = !f ? '' : `<div class="tr-gc-range" aria-hidden="true"><i class="tr-gc-zero" style="left:${pct(0)}"></i>
        <i class="tr-gc-fill${f.value < 0 ? ' neg' : ''}${running && !f.careers ? ' muted' : ''}" style="left:${pct(Math.min(0, f.value))};width:${(Math.abs(at(f.value) - at(0))).toFixed(2)}%"></i>
        ${f.ci ? `<i class="tr-gc-whisk" style="left:${pct(f.value - f.ci)};width:${(at(f.value + f.ci) - at(f.value - f.ci)).toFixed(2)}%"></i>` : ''}</div>`;
      return `<div class="tr-gc${isBest ? ' best' : isClose ? ' close' : ''}"${x.when ? ` title="${escapeHtml(x.when)}"` : ''}>
        ${isBest ? '<span class="tr-take">TAKE</span>' : isClose ? '<span class="tr-take tr-close" title="Within sampling error of the card to take. More careers can tell them apart.">CLOSE</span>' : ''}
        <div class="tr-gc-head" title="${RARITY_NAME[input.hand.rarity]}">${gameIcon(x.c.card, 'tr-gc-icon')}<span class="tr-gc-title">${escapeHtml(cardTitle(x.c))}</span></div>
        <div class="tr-gc-face">${cardFace(x.c)}${cardWage(x.c)}
        ${x.c.card === 'mentoring' ? (x.c.to ? traitHelp(x.c.to, 'Trait effect') : '') : x.c.code ? traitHelp(x.c.code, 'Trait effect') : (x.c.codes || []).map(code => traitHelp(code)).join('')}
        ${blockedText(x.blocks)}</div>
        <div class="tr-gc-value">
          ${!f ? `<div class="tr-gc-pp muted">not priced</div><div class="tr-gc-note">${escapeHtml(x.note || 'depends on the trait')}</div>`
            : `<div class="tr-gc-pp${f.value < 0 ? ' neg' : ''}${running && !f.careers ? ' pending' : ''}" title="${escapeHtml(title)}">${leftOut ? '<em>at least</em> ' : ''}<span class="tr-gc-num">${rolled ? '≈ ' : ''}${daily || `${signedPP(f.value)} PP`}</span>${rolled ? ' <em>avg</em>' : ''}${f.careers ? '' : ' <em>price</em>'}</div>
               ${daily ? `<div class="tr-gc-note">${signedPP(f.value)} PP</div>` : ''}
               ${range}${odds}
               ${leftOut ? `<div class="tr-gc-note">${leftOut}</div>` : ''}
               ${idle ? `<div class="tr-gc-note">${idle}</div>` : ''}
               ${f.newPlan ? `<div><span class="tr-gc-tag" title="${escapeHtml(`Taking this card changes the assignment plan, for what it does to coworkers' training or Luck, which the careers don't play. They play this card without that plan, so this figure leaves it out.`)}">new plan not counted</span></div>` : ''}
               ${f.onPlan && !moveTo ? `<div><span class="tr-gc-tag" title="${escapeHtml(planTagText(x))}">counts a new plan</span></div>` : ''}
               ${moveTo ? contractMoveText(moveTo) : ''}
               ${gameDailyText(x.c)}`}
        </div>
        <button type="button" class="tr-took${isBest ? ' btn-primary' : ''}" data-took="${x.slot}">I took this</button>
      </div>`;
    }).join('')}</div>`;
  }

  // The planner worker, loading the same script versions as this page.
  function plannerWorker() {
    const tag = name => document.querySelector(`script[src*="js/${name}.js"]`)?.getAttribute('src')?.match(/[?&]v=([\w.-]+)/)?.[1] || '';
    const url = document.getElementById('tr-assignments-body').dataset.worker;
    return new Worker(`${url}&traits=${tag('employee-traits')}&core=${tag('employee-core')}&planner=${tag('employee-planner')}&career=${tag('employee-career')}&model=${tag('employee-model')}`);
  }

  /* --- Career simulation ---
   * Every card in the hand, and taking nothing,
   * played out over sampled careers in planner workers: each card's figure
   * once they are in. Each run adds three times the careers already done
   * (with no limit: each halves the sampling range), split over
   * CAREER_WORKERS workers by pair (careers are paired by number, so the
   * split doesn't change them) and merged in order into one estimate. A
   * finished run's workers are kept for the next run on the same revision,
   * which reuses each worker's simulation caches; a cancel, an error or a
   * new revision ends them. */
  const CAREER_FIRST = 64;
  // Past 4, workers redo too much of each other's work to gain.
  const CAREER_WORKERS = Math.max(2, Math.min(4, ((typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4) - 1));
  let careerJob = null, careerSeq = 0;
  function refreshHandPreview() {
    if (!drawPlan || !handPreviews.size) return;
    renderAfter(['team']);
  }
  const careerRevision = () => JSON.stringify([input, objectId(team), objectId(market), assignments?.cardSettings(), taken.size, careerArrangement()]);
  const careerLabel = c => `${cardTitle(c)}: ${effectText(c)}`;
  function stopCareer(job) {
    for (const worker of job?.workers || []) {
      worker.postMessage({ kind: 'career:cancel' });
      worker.terminate();
    }
    if (job) { job.workers = null; job.running = false; }
  }
  function startCareer() {
    const revision = careerRevision();
    const previous = currentCareer();
    const done = previous?.stats?.n || 0;
    const count = done ? done * 3 : CAREER_FIRST;
    const kept = previous && !previous.running ? previous.workers : null;
    if (kept) previous.workers = null; else stopCareer(careerJob);
    // Consecutive pairs per worker, in order.
    const size = Math.ceil(count / CAREER_WORKERS);
    const parts = Array.from({ length: Math.ceil(count / size) }, (_, k) => ({ start: done + k * size, count: Math.min(size, count - k * size), completed: 0, result: null, ms: 0 }));
    const job = careerJob = { ...previous, revision, id: ++careerSeq, start: done, count, completed: 0, parts, running: true, error: null, workers: [], started: performance.now() };
    const fail = message => { if (careerJob !== job || !job.running) return; job.error = message; stopCareer(job); renderResult(); refreshHandPreview(); };
    try {
      // Where the cards are played: the last run's, or the hand's as priced.
      const spec = previous?.spec || careerSpec(pricedHand(employee(), context()), input.pick);
      if (!spec) throw Error('The cards are still being valued.');
      const { snapshot, energyValue, arrangement, plans } = spec;
      Object.assign(job, careerFields(spec));
      parts.forEach((part, k) => {
        const worker = kept?.[k] || plannerWorker();
        job.workers.push(worker);
        worker.onmessage = ({ data }) => {
          if (careerJob !== job || data.id !== job.id) return;
          if (data.type === 'career:progress') {
            part.completed = data.completed;
            job.completed = parts.reduce((sum, p) => sum + p.completed, 0);
            const el = $calc.querySelector('[data-career-progress]'), bar = $calc.querySelector('[data-career-bar]');
            if (el) el.textContent = careerProgressText(job);
            if (bar) bar.style.width = `${careerShare(job)}%`;
          } else if (data.type === 'career:done') {
            Object.assign(part, { result: data.result, completed: part.count, ms: data.computeMs });
            if (parts.some(p => !p.result)) return;
            job.stats = parts.reduce((stats, p) => EmployeeModel.api.careerMerge(stats, p.result), job.stats);
            const wall = Math.max(...parts.map(p => p.ms));
            Object.assign(job, { arms: data.arms, armPlans: data.armPlans, skipped: data.skipped, horizon: data.horizon, completed: count,
              computeMs: (job.computeMs || 0) + wall, msPerCareer: wall / count });
            job.running = false;
            renderResult();
            refreshHandPreview();
          } else if (data.type === 'career:error') fail(data.error || 'The simulation failed.');
        };
        worker.onerror = event => fail(event.message || 'The simulation worker failed.');
        worker.postMessage({ kind: 'career', id: job.id, revision, subjectId: input.pick, hand: (input.hand?.slots || []).map(slotCard),
          snapshot, options: { seed: CAREER_SEED, start: part.start, count: part.count, energyValue, arrangement, plans } });
      });
      // Workers the last run had beyond this one's parts.
      for (const worker of kept?.slice(parts.length) || []) worker.terminate();
    } catch (error) { job.error = error.message; stopCareer(job); }
    renderResult();
    refreshHandPreview();
  }

  // A priced hand's careers (EmployeeSummary's handCareer: each card on
  // its own plan), or null while its prices are still coming.
  function careerSpec(rows, subjectId, inputs) {
    if (rows.pricing?.status === 'pending' || rows.provisional) return null;
    return handCareer(rows, subjectId, inputs);
  }
  // What a career job keeps of its spec, for handFigures.
  const careerFields = spec => ({ spec, arrangement: spec.arrangement, cardParts: spec.cardParts, planKeys: spec.planKeys, arrangements: spec.arrangements });

  /* --- Dealt hands, simulated ---
   * Every dealt hand is played out over CAREER_AUTO careers as soon as it
   * can be: one hand at a time on a worker of its own, the hand on screen
   * first, each once its prices are in (they say on which plan each card
   * is played). A result is the Simulate button's first run made early: the
   * panel shows it, the pick follows it (EmployeeSummary.handPick), and "Simulate
   * more careers" adds to it. Results are kept by the hand's revision. */
  const autoCareers = { done: new Map(), queue: [], running: null, worker: null, shared: null, seq: 0 };
  // The careers a hand had when another employee was selected, more than its
  // automatic run once "Simulate more careers" has added to them, by the
  // hand's revision: going back finds them, and the next run adds to them.
  const keptCareers = new Map();
  function keepCareer(job) {
    if (!job?.stats) return;
    const { stats, arms, armPlans, skipped, horizon, computeMs, msPerCareer, spec, arrangement, cardParts, planKeys, arrangements } = job;
    keptCareers.set(job.revision, { stats, arms, armPlans, skipped, horizon, computeMs, msPerCareer, spec, arrangement, cardParts, planKeys, arrangements });
  }
  // A hand's careers by its revision: the run from here, then the kept ones,
  // then its automatic run.
  const careerOf = revision => careerJob?.revision === revision ? careerJob : keptCareers.get(revision) || autoCareers.done.get(revision);
  function stopAutoCareers() {
    autoCareers.worker?.terminate();
    Object.assign(autoCareers, { queue: [], running: null, worker: null, shared: null });
  }
  // `hands`: [{ revision, subjectId, hand }] in the order to run them.
  function queueAutoCareers(hands) {
    const wanted = new Set(hands.map(h => h.revision));
    for (const key of [...autoCareers.done.keys()]) if (!wanted.has(key)) autoCareers.done.delete(key);
    for (const key of [...keptCareers.keys()]) if (!wanted.has(key)) keptCareers.delete(key);
    if (autoCareers.running && !wanted.has(autoCareers.running.revision)) { autoCareers.worker?.terminate(); autoCareers.worker = null; autoCareers.running = null; }
    autoCareers.queue = hands.filter(h => !autoCareers.done.has(h.revision) && h.revision !== autoCareers.running?.revision);
    autoCareers.shared = null;
    nextAutoCareer();
  }
  // The hand on screen goes to the front of the line.
  function hastenAutoCareer(revision) {
    const at = autoCareers.queue.findIndex(h => h.revision === revision);
    if (at > 0) autoCareers.queue.unshift(...autoCareers.queue.splice(at, 1));
  }
  const autoCareerPending = revision => autoCareers.running?.revision === revision || autoCareers.queue.some(h => h.revision === revision);
  function nextAutoCareer() {
    if (autoCareers.running) return;
    // Nothing left: the worker goes, and its memory with it.
    if (!autoCareers.queue.length) { autoCareers.worker?.terminate(); autoCareers.worker = null; return; }
    // The next hand waits for its prices (onPriced calls again).
    if (autoCareers.queue[0].batch.status === 'pending') return;
    // The snapshot, energy and arrangement every hand of this line shares.
    if (!autoCareers.shared) {
      try {
        autoCareers.shared = careerInputs();
      } catch { autoCareers.queue = []; return; }
    }
    const next = autoCareers.running = { ...autoCareers.queue.shift(), id: ++autoCareers.seq };
    let spec;
    try {
      spec = careerSpec(withQuotes(handRows(next.emp, next.dealt), next.batch), next.subjectId, autoCareers.shared) || { error: 'The cards are still being valued.' };
    } catch (error) { spec = { error: error.message }; }
    const settle = result => {
      if (autoCareers.running !== next) return;
      autoCareers.done.set(next.revision, result);
      autoCareers.running = null;
      // The hand on screen takes it up, unless a run started here has it.
      if (next.revision === careerRevision() && careerJob?.revision !== next.revision) renderResult();
      refreshHandPreview();
      nextAutoCareer();
    };
    try {
      const worker = autoCareers.worker ||= plannerWorker();
      worker.onmessage = ({ data }) => {
        if (data.id !== next.id) return;
        if (data.type === 'career:done') settle({ stats: EmployeeModel.api.careerMerge(undefined, data.result), arms: data.arms, armPlans: data.armPlans, skipped: data.skipped, horizon: data.horizon,
          computeMs: data.computeMs, ...careerFields(spec) });
        else if (data.type === 'career:error' || data.type === 'career:cancelled') settle({ error: data.error || 'The simulation was cancelled.' });
      };
      worker.onerror = event => { autoCareers.worker?.terminate(); autoCareers.worker = null; settle({ error: event.message || 'The simulation worker failed.' }); };
      // By revision, so the worker frees each hand's simulation when the next arrives.
      if (spec.error) throw Error(spec.error);
      worker.postMessage({ kind: 'career', id: next.id, revision: next.revision, subjectId: next.subjectId, hand: next.hand, snapshot: spec.snapshot,
        options: { seed: CAREER_SEED, start: 0, count: CAREER_AUTO, energyValue: spec.energyValue, arrangement: spec.arrangement, plans: spec.plans } });
    } catch (error) { settle({ error: error.message }); }
  }
  // The simulation of the hand on screen: the one run from here, or the
  // dealt hand's automatic run, which becomes it.
  function currentCareer() {
    const revision = careerRevision();
    if (careerJob?.revision === revision) return careerJob;
    const done = careerOf(revision);
    if (!done?.stats) return null;
    stopCareer(careerJob);
    keepCareer(careerJob);
    // The automatic run had one worker; the next run splits over CAREER_WORKERS.
    return careerJob = { revision, id: ++careerSeq, start: 0, count: done.stats.n, completed: done.stats.n, parts: [], running: false, error: null, workers: null,
      msPerCareer: done.computeMs / done.stats.n / CAREER_WORKERS, ...done };
  }
  // Whether the hand on screen waits for its first careers.
  const careersRunning = () => !currentCareer()?.stats && (autoCareerPending(careerRevision()) || (careerJob?.revision === careerRevision() && !!careerJob.running));
  const careerShare = job => (100 * (job.start + job.completed) / (job.start + job.count)).toFixed(1);
  const careerProgressText = job => `Simulating careers: ${(job.start + job.completed).toLocaleString()} of ${(job.start + job.count).toLocaleString()}…`;
  // How long a run takes, roughly.
  const aboutTime = ms => ms < 1500 ? 'a second or so' : ms < 90e3 ? `about ${Math.round(ms / 1000)} s` : `about ${Math.round(ms / 60e3)} min`;

  // Under the hand: how many careers the figures rest on, More careers
  // (which only narrows the ranges) and the figures over the working life.
  let careerChartOpen = false;
  function careerControls() {
    const job = currentCareer();
    const s = job?.stats, slots = input.hand?.slots || [];
    // A line per card the careers played: its arms weighed as its figure.
    const rows = s ? [...new Set(job.arms)].filter(slot => slot !== null).map(slot => ({ slot, c: slotCard(slots[slot]), arms: EmployeeSummary.careerArms(job, slot) }))
      .filter(r => r.c && r.arms) : [];
    const next = s ? s.n * 3 : 0;
    const controls = job?.running
      ? `<span data-career-progress role="status">${careerProgressText(job)}</span> <button type="button" data-career-cancel>Cancel</button>
        <div class="tr-cs-bar" aria-hidden="true"><i data-career-bar style="width:${careerShare(job)}%"></i></div>`
      : s ? `<span>${s.n.toLocaleString()} careers</span>
        <button type="button" data-career title="${next.toLocaleString()} more careers, which halve each card's range">More careers${job.msPerCareer ? ` · ${aboutTime(job.msPerCareer * next)}` : ''}</button>`
        : careersRunning() ? '' : '<button type="button" data-career>Run careers</button>';
    const chart = s && rows.length ? `<button type="button" data-career-chart aria-expanded="${careerChartOpen}">${careerChartOpen ? 'Hide over time' : 'Over time'}</button>` : '';
    return `<div class="tr-career">
      <div class="tr-cs-controls">${controls}${chart}
        ${help('How the careers work', `Each card's figure plays out the employee's whole working life from today, once for each card in this hand and once for taking nothing, with the same random draws, and averages the difference. Each card is played with the moves its price counts, made today: the plan your team follows without the card, or, for a card whose price plans the team again around it (marked "counts a new plan"), that plan, less what its moves cost the rest of the team. A Wild card is played with the moves each trait it can give calls for, weighed by its chance; traits whose moves it reaches less than one time in ten count at their price instead, and so do all but the likeliest of the plans its traits call for, which saves most of the wait and changes little. Nobody moves after that. Until the assignment plan has finished, the careers play where everyone is now. Reroll keeps its price: each card of a new hand would take its own moves. A card that gives a coworker trait (Trainer, Lucky Charm, Jinx) on a plan of its own is played without that plan and marked "new plan not counted": the careers don't play the coworkers' training. The dealt hand gets ${CAREER_AUTO} careers to start with; until they are in, each card shows its price. The employee trains as often as their daily training allowance lets them (Trainer coworkers raise it), whenever a +1 drill or the average hand would earn more than the energy is worth. Where none does and no card of the hand pays without one, the careers can't tell the cards apart, and the figures stay the prices. Each hand comes from the game's card pool at your Luck and Management odds, and the careers take the card with the highest career value. They take Reroll when a fresh hand is worth more (at most ${EmployeeModel.MAX_REROLLS} in a row), and Wild Card lands on one of its outcomes at random. Each extra training from Second Wind is worth a fresh hand's expected best card, where a further Second Wind counts as nothing, so chains end. The whisker on a card's bar is the 95% range of the sampling error; CLOSE marks a card the careers can't yet tell from the one to take. More careers runs three times as many again, which halves the ranges. The careers leave out random events, quitting and price changes.`)}
        ${job?.error ? ` <span class="tr-warn">${escapeHtml(job.error)}</span>` : ''}</div>
      ${careerChartOpen && rows.length ? careerChart(job, rows) : ''}
    </div>`;
  }

  // Mean cumulative PP against taking nothing, by working day, a line per card.
  function careerChart(job, rows) {
    const s = job.stats, days = s.curve[0].length;
    if (days < 1 || !rows.length) return '';
    // A plan's cost to the team is spread evenly over the working days.
    const curveOf = ({ weights, pair, cost }) => s.curve[0].map((_, d) => (pair ? s.curve[pair[0]][d] - s.curve[pair[1]][d]
      : weights.reduce((sum, w, k) => sum + w * s.curve[k][d], 0)) / s.n - cost * (d + 1) / days);
    const series = rows.map(r => ({ ...r, values: [0, ...curveOf(r.arms)] }));
    const all = series.flatMap(x => x.values);
    const min = Math.min(0, ...all), max = Math.max(0, ...all);
    // Drawn at the box's own width, so text stays at its CSS size on phones.
    const W = Math.round(Math.max(300, Math.min(1200, ($calc.clientWidth || 640) - 26))), H = 220, L = 44, T = 10, B = 26;
    const narrow = W < 480;
    const short = c => c.card !== 'drill' ? cardTitle(c) : narrow ? effectText(c) : `${cardTitle(c)} ${effectText(c)}`;
    // Room for the longest end label (about 6.2px a character at 11px).
    const R = Math.min(Math.round(W * 0.4), 14 + Math.max(...series.map(sr => short(sr.c).length)) * 6.2);
    const step = 10 ** Math.floor(Math.log10(Math.max(1e-9, (max - min) / 4)));
    const tick = [1, 2, 5, 10].map(m => m * step).find(t => (max - min) / t <= 5) || step * 10;
    // The axis runs from tick to tick, so every value sits inside the grid.
    const lo = Math.floor(min / tick - 1e-9) * tick, hi = Math.max(lo + tick, Math.ceil(max / tick - 1e-9) * tick);
    const x = d => L + d / days * (W - L - R), y = v => T + (hi - v) / (hi - lo) * (H - T - B);
    const yTicks = [];
    for (let v = lo; v <= hi + tick / 2; v += tick) yTicks.push(Math.abs(v) < tick / 2 ? 0 : v);
    const tickText = v => v === 0 ? '0' : tick >= 1 ? `${v < 0 ? '−' : ''}${Math.round(Math.abs(v)).toLocaleString()}` : signedPP(v);
    const dayStep = [1, 2, 5, 10, 20, 50].find(t => days / t <= (narrow ? 5 : 8)) || 100;
    const xTicks = [];
    for (let d = 0; d <= days; d += dayStep) xTicks.push(d);
    // End labels, nudged apart so they never overlap.
    const labels = series.map(sr => ({ sr, y: y(sr.values[days]) })).sort((a, b) => a.y - b.y);
    for (let i = 1; i < labels.length; i++) labels[i].y = Math.max(labels[i].y, labels[i - 1].y + 13);
    for (let i = labels.length - 1; i >= 0; i--) labels[i].y = Math.min(labels[i].y, i === labels.length - 1 ? H - B : labels[i + 1].y - 13);
    job.chart = { series: series.map(sr => ({ label: careerLabel(sr.c), slot: sr.slot, values: sr.values })), days, x0: L, x1: W - R, width: W };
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
      if (panel && careerJob?.stats) panel.outerHTML = careerControls();
    }, 150);
  }
  function careerHover(ev) {
    const plot = ev.target.closest?.('.tr-cs-plot'), chart = careerJob?.chart;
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
    if (careerJob && careerJob.revision !== careerRevision()) { stopCareer(careerJob); keepCareer(careerJob); careerJob = null; }
    hastenAutoCareer(careerRevision());
    if (!findEmployee(input.pick)) return;
    const t = taken.get(input.pick);
    if (t) {
      const wait = t.gaveUp ? `The game hasn't recorded a pick yet. Pick the card in the game, then <button type="button" class="tr-link" data-confirm>check again</button>.`
        : `Waiting for the game to record it; checking every ${CONFIRM_EVERY_MS / 1000} seconds. <button type="button" class="tr-link" data-confirm>Check now</button>`;
      $calc.innerHTML = `<p class="tr-emp-took" role="status" tabindex="-1"><strong>Took ${escapeHtml(t.text)}.</strong> This records your choice; it does not choose a card in the game. Recommendations resume once the game shows the pick. ${wait} Or <button type="button" class="tr-link" data-reload>reload everything</button>.</p>`;
      return;
    }
    if (taken.size) { $calc.innerHTML = '<p class="tr-warn">You recorded a training choice. Reload from the game before comparing more cards.</p>'; return; }
    const sel = findEmployee(input.pick);
    if (!canAct(sel.emp, sel.entry)) { $calc.innerHTML = idleNote(sel, 'You can compare their training cards here'); return; }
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
    const hand = pricedHand(e, ctx);
    const v = verdict(hand);
    const done = confirmed?.emp === input.pick ? `<p class="tr-calc-sub tr-confirmed">The game recorded ${escapeHtml(confirmed.text)}.</p>` : '';
    const note = done + dealtNote();

    $calc.innerHTML = `
      ${note ? `<div class="tr-hand">${note}</div>` : ''}
      ${toolLine(hand)}
      ${hand.length ? refineLine(hand, v.pick) : ''}
      ${v.html}
      ${hand.length ? `<div class="tr-hand-row">${handCards(hand, v.pick, careersRunning())}
        ${help('What the card values mean', `Each figure comes from the careers once they are in (How the careers work, below the cards); until then it is the card's price, worked out as follows. Each value is the extra profit per day the card adds, at the PP money value, averaged over the employee's remaining working days. Below it are the production points the card adds before retirement, counting coworkers and moves between your companies. ${escapeHtml(hand.scope)} Wild card averages every trait it can give with equal weight, leaving out traits the employee has, conflicting traits, traits for the other gender and partner traits. It adds +${EmployeeModel.CFG.wildCardStatGain} to a random stat, each stat equally likely. Recruiter scouts one hand a day for any of your companies, rolled as if you had 5 more Management levels: it counts on each day a seat opens in one of your companies before the employee retires (a seat that is empty now, or an employee's when they retire) and your other Recruiters' scouts don't cover it already, and is worth 0 when none does. The Recruit still costs its energy. When Two new habits gives a trait this tool can't price, such as Trainer when you have no energy to train, it shows the other trait's value as "at least". Wages use hired and trained Production; Negotiation and Long contract reduce wage expectation before Greedy or Modest applies. Cram counts the training it costs and Double down the better next hand, each as a fresh hand later in the working life, net of its energy. Long shot is its gain times its chance. Health kick is a day's profit, the day it adds before retiring. Study buddy adds the coworker's +1 in their company. Long contract counts a planned move for them as made before the card, so move them first. It doesn't count that they can't be moved or fired for the ${EmployeeModel.CFG.cards.longContractDays} days after. ${toolboxHelp()} "Game" is the daily profit the game shows on the card. It counts only today's change, at the market price, so it differs from the career average.`)}</div>
      ${careerControls()}` : ''}
      ${warnings.length ? `<ul class="tr-facts">${warnings.map(w => `<li class="tr-warn">${w}</li>`).join('')}</ul>` : ''}`;
  }

  // One line over the hand, always there so the hand below doesn't move:
  // a progress bar while values may still change, then what they rest on.
  // Card values come in two steps: first with tools where they are now,
  // then again once the assignment plan has placed them.
  // `pick`: the verdict's (EmployeeSummary.handPick). Careers played in the
  // plan's arrangement count its moves and tools even where the pricer fell
  // back; the prices left, and careers played with no plan, don't.
  function refineLine(hand, pick) {
    const pending = hand.pricing?.status === 'pending', planning = !!plan?.running;
    if (!pending && !planning && careersRunning()) {
      return `<div class="tr-refine" role="status"><span>Running ${CAREER_AUTO} careers… The pick may still change.</span>${EmployeeAssignments.busyBar()}</div>`;
    }
    if (!pending && !planning) {
      const final = Object.keys(plannedTools()).length ? 'Final values, with tools placed by the assignment plan.' : 'Final values.';
      const staying = hand.pricing?.status === 'done' ? [] : pick.figures ? EmployeeSummary.stayingFigures(pick) : null;
      const text = !staying || staying.length === pick.figures.size ? 'Current-company values.'
        : staying.length ? `${final} ${escapeHtml(staying.map(x => cardTitle(x.c)).join(', '))}: current-company value${staying.length === 1 ? '' : 's'}.` : final;
      return `<div class="tr-refine is-done" role="status"><span>${text}</span><div class="tr-refine-bar" aria-hidden="true"></div></div>`;
    }
    const wait = hand.provisional ? 'The pick may still change.' : 'Wait before you pick.';
    const text = pending && planning ? `Valuing the cards… ${wait}`
      : pending ? `${plan && !plan.running ? 'Step 2 of 2: valuing the cards with the planned tools' : 'Valuing the cards'}… ${wait}`
        : `Step 1 of 2: the assignment plan is placing tools; values may change after. ${wait}`;
    return `<div class="tr-refine" role="status"><span>${text}</span>${EmployeeAssignments.busyBar()}</div>`;
  }

  // Over a hand where holding a tool changes a card's value (the employee
  // holds Handy or Improviser, or a card gives or takes one): which tool the
  // values count, or a prompt to register one that suits their company.
  function toolLine(hand) {
    const { emp, entry } = findEmployee(input.pick);
    const codes = hand.flatMap(({ c }) => c.card === 'habitPair' ? c.codes || [] : c.card === 'mentoring' ? [c.code, c.to]
      : c.card === 'habit' || c.card === 'rehab' ? [c.code] : []);
    if (emp.toolItem || ![...(emp.traits || []).map(t => t.code), ...codes].some(code => TOOL_TRAITS.includes(code))) return '';
    const who = escapeHtml(emp.name), planned = plannedTool(emp._id);
    const text = planned ? `The assignment plan gives ${who} ${escapeHtml(planned.name)}; card values count it.`
      : plan?.running ? 'The assignment plan is still placing your tools.'
        : `Card values allow for handing ${who} a tool from your companies or your spares.`;
    return `<p class="tr-tool-for tr-muted">${text}</p>`;
  }

  // --- Your employees ---
  /* The account's tools from its transaction log (EmployeeTeam.readToolLog
   * and EmployeeAssignments.toolLogOf), saved per account as it reads: the
   * first load reads many places in the log at once, a later load reads
   * only newer pages, and a read that stopped carries on where it was.
   * Employee Training and Top Products share one read per account;
   * `onProgress(at)` hears how far back it has read. */
  const toolReads = new Map();
  const TX_LIST = 'transaction.getPaginatedTransactions';
  function loadToolLog(userId, onProgress = null) {
    let read = toolReads.get(userId);
    if (!read) {
      const key = `tr-tool-log-v1:${userId}`, listeners = new Set();
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(key) || 'null'); } catch { /* unreadable: start again */ }
      const promise = EmployeeTeam.readToolLog({ saved, toolCodes: codes => codes.filter(code => EmployeeModel.toolTypeOfCode(code)),
        fetchPage: (input, { retry = true } = {}) => trpc(TX_LIST, { userId, limit: 100, ...input }, { retry }),
        // A sliced first read: one batch a round, no retries (a failed round reads page by page instead).
        fetchPages: inputs => trpcMany(TX_LIST, inputs.map(input => ({ userId, ...input })), { retry: false }),
        save: state => { try { localStorage.setItem(key, JSON.stringify(state)); } catch { /* storage blocked */ } },
        onProgress: at => listeners.forEach(fn => fn(at)),
      }).then(({ rows, complete, error, sliceError }) => {
        if (sliceError) console.warn('[training] tool history read page by page after a sliced read failed', sliceError);
        if (error) console.warn('[training] tool history stopped part-way', error);
        return { owned: EmployeeAssignments.toolLogOf(userId, rows), complete };
      }).finally(() => toolReads.delete(userId));
      toolReads.set(userId, read = { promise, listeners });
    }
    if (onProgress) read.listeners.add(onProgress);
    return read.promise;
  }

  async function loadTeam(username) {
    const step = (n, state, info) => steps.setStep(n, state, info);
    const user = await EmployeeTeam.player(username, step);
    const companies = await EmployeeTeam.companies(user, step);
    // The tool history reads alongside; once the rest is in, the employees
    // step waits for it and says how far back it has read.
    let toolsAt = '', toolsShown = false, toolsDone = false;
    const showTools = () => steps.setStep(3, 'active', { sub: 'Reading your tool history',
      count: toolsAt ? `back to ${new Date(toolsAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}` : '' });
    const toolLog = loadToolLog(user._id, at => { toolsAt = at; if (toolsShown) showTools(); })
      .catch(err => { console.warn('[training] tool history failed', err); return null; })
      .finally(() => { toolsDone = true; });
    const reading = EmployeeTeam.staff(companies, step);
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
        const summary = { ...ProductPickerTool.incomeSummary(m), projectedSelfWork: ProductPickerTool.selfWorkProjection(m) };
        profitSub = summary.statsMissing ? 'Work history unavailable' : summary.unpriced ? 'Some products unpriced' : 'Profit and self-work estimate ready';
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
    const team = EconomySnapshot.teamOf({ user, homeIncomeTax: incomeTax[user.country], toolLog: tools,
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
      trainingsPerDay: emp.trainingsPerDay || 1,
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

  // Who gets the Train tag: the trainings among the actions the energy on
  // hand pays for, as Spend energy ranks them. Without an energy reading, a
  // day's worth of actions.
  function trainTagged() {
    const energy = energyNow() ?? 10 * (dailyActions() ?? 5);
    const ready = energyActions().ready;
    return new Set(ready.slice(0, affordable(ready, energy))
      .filter(r => r.kind === 'train').map(r => r.emp._id));
  }

  function actionsStatus(pending) {
    const text = pending === 'plan' ? 'The planner is comparing assignments'
      : pending === 'values' ? 'Valuing trainings with employee moves' : 'Working out who is worth keeping';
    const order = actions.feed.carried && !plan?.running ? 'The last values stay until it finishes.' : 'The order may change.';
    return `<div class="tr-refine" role="status"><span>${text}… ${order}</span>${EmployeeAssignments.busyBar()}</div>`;
  }

  // Flags for an employee's row: Keep or replace verdict, mismatch, a
  // hand waiting, one of the top trainings, trained today.
  function flagsOf(emp, entry, verdicts, topTrain) {
    const v = verdicts.get(emp._id);
    return [
      v && v !== 'keep' ? `<span class="tr-badge tr-badge-${v}">${VERDICT[v]}</span>` : '',
      mismatchOf(emp, entry.company) ? `<span class="tr-badge tr-badge-mismatch" title="${escapeHtml(mismatchOf(emp, entry.company))}">Mismatch</span>` : '',
      pendingHand(emp) ? '<span class="tr-badge tr-badge-hand">Hand</span>'
        : doneToday(emp) ? '<span class="tr-badge">Trained</span>'
          : topTrain.has(emp._id) ? '<span class="tr-badge tr-badge-train">Train</span>' : '',
    ].join('');
  }

  // --- Candidates ---
  // The recruiting slots can't be read with an API key (getCandidates is
  // session-only), so candidates are typed in from their cards. Each is
  // priced like a hire (EmployeeCore.candidateValue) in the chosen company,
  // plus what their nationality, gender, Production and wage do to the
  // traits of the coworkers they'd join. The verdict weighs the best one
  // against rerolling the hand until someone clears the bar.
  // Typed cards are kept for the browser session only: a hand is decided on
  // within the day, and an old draft read back later would look like game data.
  // The game deals a paid hand per company, so each company has its own typed
  // hand; the rerolls count is the account's, as its energy is.
  const RECRUIT_KEY = 'tr-recruit-v2';
  const SLOTS = 3;   // a paid hand deals 3 candidates
  const LETTERS = 'ABC';
  // The hire card shows the happiness Responsibility gives a newcomer
  // (50 + 3 a point), not the stat, so that is what's typed. `expect` is
  // the card's coloured %: the wage against the market for their Production.
  // `traitArg` is Specialist's good or Diamond in the Rough's stat.
  // Gender starts unset, so a candidate isn't priced as a man by default.
  const CAND_FIELDS = ['rarity', 'age', 'gender', 'nat', 'wage', 'expect', 'production', 'happiness', 'luck', 'potential', 'trait', 'traitArg'];
  const blankCand = () => Object.fromEntries(CAND_FIELDS.map(k => [k, '']));
  const savedCand = c => ({ ...blankCand(), ...Object.fromEntries(CAND_FIELDS.filter(k => c?.[k] != null).map(k => [k, String(c[k])])) });
  const blankHand = () => Array.from({ length: SLOTS }, blankCand);
  function savedHand(list) {
    const cands = Array.isArray(list) ? list.slice(0, SLOTS).map(savedCand) : [];
    while (cands.length < SLOTS) cands.push(blankCand());
    return cands;
  }
  function loadRecruit() {
    const fresh = { company: '', day: todayUtc(), rerolls: 0, hands: {}, seen: null };
    // Drafts once kept across days in localStorage are dropped.
    try { localStorage.removeItem('tr-recruit-v1'); } catch { /* storage blocked */ }
    try {
      const saved = JSON.parse(sessionStorage.getItem(RECRUIT_KEY) || 'null');
      if (!saved) return fresh;
      const hands = Object.fromEntries(Object.entries(saved.hands && typeof saved.hands === 'object' ? saved.hands : {}).map(([id, list]) => [id, savedHand(list)]));
      // A single hand, as once saved, belongs to the company it was typed for.
      if (Array.isArray(saved.cands) && saved.company && !hands[saved.company]) hands[saved.company] = savedHand(saved.cands);
      // Rerolls restart at 00:00 UTC; the typed hands stay (a paid hand doesn't expire).
      return { ...fresh, company: saved.company || '', seen: Array.isArray(saved.seen) ? saved.seen : null, hands, rerolls: saved.day === fresh.day ? saved.rerolls || 0 : 0 };
    } catch { return fresh; }
  }
  // The hand typed for a company, blank until something is typed.
  const handOf = id => (recruit.hands[id] ??= blankHand());
  const isBlank = cands => cands.every(c => CAND_FIELDS.every(k => c[k] === ''));
  let recruit = loadRecruit();
  function syncDay(day = todayUtc()) {
    if (recruit.day === day) return false;
    recruit.day = day;
    recruit.rerolls = 0;
    actions.newDay();
    saveRecruit();
    return true;
  }
  const saveRecruit = () => {
    const hands = Object.fromEntries(Object.entries(recruit.hands).filter(([, h]) => !isBlank(h)));
    try { sessionStorage.setItem(RECRUIT_KEY, JSON.stringify({ ...recruit, hands })); } catch { /* storage blocked */ }
  };
  let countries = null;   // [{ _id, name }] by name, once loaded
  const $recruit = document.getElementById('tr-recruit-body');
  const countryName = id => countries?.find(c => c._id === id)?.name || 'Unknown';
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
  // The company the Hire form is for. Only called with a team loaded, and a
  // loaded team always has a company: loadTeam refuses an account without one.
  const recruitEntry = () => team.companies.find(x => x.company._id === recruit.company)
    || team.companies.find(x => x.employees.length < headcountCap(x.company)) || team.companies[0];

  // The coworker traits a typical newcomer (a local man, average
  // Production) holds back here (with everyone but `without`), as text;
  // none when they help on balance.
  function typicalHireHarm(entry, without = null) {
    if (!market?.ppValue) return [];
    const production = 2.5;
    const { value, notes } = newcomerImpact(entry, { gender: 'male', nationality: entry.region?.country, production,
      wage: production / EmployeeModel.CFG.outputDivisor * market.ppValue }, without);
    return value < 0 ? notes : [];
  }

  // What a newcomer's gender, nationality and Production do to this
  // company's coworker traits (all but `without`, if given), where the
  // difference is worth noticing: [{ want, why, value }], biggest first. A
  // Man Hater wants a woman, a Nationalist a local, a Cosmopolitan a
  // nationality the company lacks.
  const PREF_MIN = 10;   // PP
  function hirePrefs(entry, without = null) {
    const employees = without ? entry.employees.filter(x => x._id !== without._id) : entry.employees;
    if (!employees.length || !market?.ppValue) return [];
    const local = entry.region?.country;
    const at = ({ gender = 'male', nationality = local, production = 2.5 }) =>
      newcomerImpact(entry, { gender, nationality, production, wage: production / EmployeeModel.CFG.outputDivisor * market.ppValue }, without);
    // The reason names only the traits that move differently for the two
    // newcomers: a trait both move alike adds nothing to the difference.
    const pref = (want, other, a, b) => {
      const value = a.value - b.value;
      if (value < PREF_MIN) return null;
      const diff = new Map();
      for (const x of a.parts) diff.set(x.key, { text: x.text, value: x.value });
      for (const x of b.parts) { const d = diff.get(x.key) || { text: x.text, value: 0 }; diff.set(x.key, { ...d, value: d.value - x.value }); }
      const traits = [...diff.values()].filter(d => Math.abs(d.value) >= 0.5).sort((x, y) => Math.abs(y.value) - Math.abs(x.value)).map(d => d.text);
      return { want, value, why: `${signedPP(value)} PP over ${other} for coworkers' traits${traits.length ? `: ${traits.join(', ')}` : ''}` };
    };
    const f = at({ gender: 'female' }), m = at({ gender: 'male' });
    const out = [pref('a woman', 'a man', f, m), pref('a man', 'a woman', m, f)];
    // Nationalities: a local, each one already in the company, and one new to it.
    const here = new Set(employees.map(x => x.nationality).filter(Boolean));
    const nats = [...new Set([local, ...here].filter(Boolean))].map(n => ({ n, label: n === local ? `a local (${countryName(n)})` : `a hire from ${countryName(n)}` }));
    nats.push({ n: '\0new', label: 'a nationality new to the company' });
    for (const x of nats) x.v = at({ nationality: x.n });
    const best = nats.reduce((a, x) => x.v.value > a.v.value ? x : a), worst = nats.reduce((a, x) => x.v.value < a.v.value ? x : a);
    // When a nationality new to the company does about as well as the best,
    // any nationality but the ones that do worse will do: name those rather
    // than the one country that happens to score highest. Only the local
    // does worse: say "a foreigner"; only nationalities new to the company
    // do well: say so.
    const fresh = nats[nats.length - 1], avoid = nats.filter(x => best.v.value - x.v.value >= PREF_MIN);
    const names = avoid.map(x => countryName(x.n));
    const want = best.v.value - fresh.v.value >= PREF_MIN ? best.label
      : avoid.length === 1 && avoid[0].n === local ? 'a foreigner'
      : avoid.length === nats.length - 1 ? fresh.label
      : `anyone not from ${names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : names[0]}`;
    // What it is measured against, by kind: the nationalities doing about as
    // badly as the worst are named together, and a foreign one never by its
    // country, which would read as if only that country did badly.
    const low = nats.filter(x => x.v.value - worst.v.value < PREF_MIN);
    const isLocal = low.some(x => x.n === local), isNew = low.includes(fresh), isHere = low.some(x => x.n !== local && x !== fresh);
    const other = isLocal && !isNew && !isHere ? worst.label
      : !isLocal && isNew && isHere ? 'a foreigner'
      : [isLocal && 'a local', isHere && 'a nationality already in the company', isNew && 'a nationality new to the company'].filter(Boolean).join(' or ');
    out.push(pref(want, other, best.v, worst.v));
    const hi = at({ production: 4 }), lo = at({ production: 1 });
    out.push(pref('high Production', 'low Production', hi, lo), pref('low Production', 'high Production', lo, hi));
    return out.filter(Boolean).sort((a, b) => b.value - a.value);
  }
  const prefsHtml = (prefs, head, cls = '') => prefs.length ? `<div class="tr-hire-prefs${cls}"><span>${head}</span><ul>${prefs.map(x => `<li><strong>${escapeHtml(x.want[0].toUpperCase() + x.want.slice(1))}</strong> <small>${escapeHtml(x.why)}</small></li>`).join('')}</ul></div>` : '';

  const stat = n => Number.isInteger(n) && n >= 1 && n <= maxStat();
  const CAND_STATS = ['production', 'luck', 'happiness'];
  const candStatPoints = c => {
    const [p, l, r] = [numOrNull(c.production), numOrNull(c.luck), candResponsibility(numOrNull(c.happiness))];
    return [p, l, r].every(stat) ? p + l + r : null;
  };
  const rangeText = ({ min, max }) => min === max ? `${min}` : `${min}–${max}`;
  // The traits a candidate of this rarity and gender can be dealt.
  const candTraits = c => {
    const tier = tierOf(c);
    return EC.TRAITS.filter(t => t.weight > 0 && (!t.gender || !c.gender || t.gender === c.gender)
      && (!tier || tier.negativeTraits || t.polarity !== 'negative'));
  };

  const PLACE_TEXT = { homeCore: 'in a home core region', home: 'in their home country', abroad: 'abroad' };
  // Fields with few values are picked, not typed: a click, or the key shown
  // on a focused group, which also moves on to the next field. Getters: the
  // model's CFG is only there once its .wasm has loaded.
  const CAND_PICKS = {
    rarity: { label: 'Rarity', opts: RARITIES.map(r => [r, RARITY_NAME[r][0], RARITY_NAME[r]]),
      keys: Object.fromEntries(RARITIES.map(r => [r[0], r])) },
    gender: { label: 'Gender', opts: [['male', '♂ Male'], ['female', '♀ Female']], keys: { m: 'male', f: 'female' } },
    potential: { label: 'Potential', icon: 'potential',
      get opts() {
        const tiers = EmployeeModel.CFG.recruiting.tiers;
        const lo = Math.min(...tiers.map(t => t.potential.min)), hi = Math.max(...tiers.map(t => t.potential.max));
        return Array.from({ length: hi - lo + 1 }, (_, k) => String(lo + k)).map(n => [n, n]);
      },
      // 5–9 by their digit, 10 by 0.
      get keys() { return Object.fromEntries(this.opts.map(([n]) => [n.at(-1), n])); } },
  };
  // A stat on the card, with − and + beside it. Happiness moves 3 at a time.
  const CAND_STEPS = {
    production: { label: 'Production', icon: 'production', get min() { return 1; }, get max() { return maxStat(); }, step: 1 },
    luck: { label: 'Luck', icon: 'luck', get min() { return 1; }, get max() { return maxStat(); }, step: 1 },
    happiness: { label: 'Happiness', icon: 'responsibility', get min() { return NEW_HIRE_HAPPINESS + respHappiness(1); },
      get max() { return NEW_HIRE_HAPPINESS + respHappiness(maxStat()); }, get step() { return respHappiness(1); } },
  };
  // The next value a − or + gives: from the least when nothing is typed.
  function stepValue(k, value, dir) {
    const s = CAND_STEPS[k], n = numOrNull(value);
    if (n == null) return s.min;
    const on = s.min + Math.round((n - s.min) / s.step) * s.step;
    return Math.min(s.max, Math.max(s.min, on === n ? n + dir * s.step : on));
  }
  // The card's points against its rarity: a count that doesn't fit is
  // likely a typo, and says so.
  function pointsHtml(c) {
    const tier = tierOf(c), n = candStatPoints(c), name = RARITY_NAME[c.rarity];
    if (!tier) return n == null ? '' : `${n} stat points`;
    if (n == null) return `${name}: ${rangeText(tier.statPoints)} stat points`;
    const fits = n >= tier.statPoints.min && n <= tier.statPoints.max;
    return fits ? `${n} stat points · ${name} has ${rangeText(tier.statPoints)}`
      : `<span class="tr-warn">${n} stat points, but ${/^[AEIOU]/.test(name) ? 'an' : 'a'} ${name} has ${rangeText(tier.statPoints)}: check the card</span>`;
  }
  // The game colours the % green below the market and red above it.
  const expectTone = v => { const n = numOrNull(v); return n == null || n === 0 ? '' : n < 0 ? 'tr-pos' : 'tr-neg'; };
  // The company's country and the nationalities already on the team come
  // first: most candidates are one of those.
  function natOptions(selected, entry) {
    if (!countries) return '<option value="">Loading countries…</option>';
    const byId = new Map(countries.map(n => [n._id, n]));
    // The team's nationalities, the most held first.
    const counts = new Map();
    for (const x of team.companies.flatMap(x => x.employees)) if (x.nationality) counts.set(x.nationality, (counts.get(x.nationality) || 0) + 1);
    const mix = [...counts].sort((a, b) => b[1] - a[1]).map(([n]) => n);
    const common = [...new Set([entry.region?.country, ...mix])].filter(id => byId.has(id));
    let marked = false;
    const opt = n => {
      const sel = !marked && n._id === selected;
      if (sel) marked = true;
      return `<option value="${n._id}"${sel ? ' selected' : ''}>${escapeHtml(n.name)}</option>`;
    };
    const top = common.map(id => opt(byId.get(id))).join('');
    return `<option value="">Choose…</option>${top ? `<optgroup label="Common">${top}</optgroup><optgroup label="All countries">` : ''}${countries.map(opt).join('')}${top ? '</optgroup>' : ''}`;
  }
  // The second field Specialist and Diamond in the Rough take: the good, or
  // the stat, the card names for the trait.
  function traitArgField(c, i, entry, id) {
    const kind = EC.TRAIT[c.trait]?.arg;
    const option = (v, t) => `<option value="${escapeHtml(v)}"${c.traitArg === v ? ' selected' : ''}>${escapeHtml(t)}</option>`;
    if (kind === 'good') {
      const own = entry.company.itemCode;
      const goods = [...new Set((market?.list || []).map(p => p.code))].filter(g => g !== own).sort((a, b) => productName(a).localeCompare(productName(b)));
      return `<label class="tr-field" for="${id('traitArg')}"><span>Specialist's good</span><select id="${id('traitArg')}" data-c="${i}" data-k="traitArg">
        ${option('', 'Not entered (this company\'s)')}${option(own, `${productName(own)}, this company's`)}${goods.map(g => option(g, productName(g))).join('')}</select></label>`;
    }
    if (kind === 'stat') {
      return `<label class="tr-field" for="${id('traitArg')}"><span>Diamond in the Rough's stat</span><select id="${id('traitArg')}" data-c="${i}" data-k="traitArg">
        ${option('', 'Not entered (any stat)')}${['production', 'responsibility', 'luck'].map(s => option(s, STAT[s])).join('')}</select></label>`;
    }
    return '';
  }
  // One candidate laid out as the game's card: rarity, nationality, gender,
  // age, Production, Luck and happiness, Potential, the trait, then the
  // wage and its %.
  function candCard(c, i, entry) {
    const id = k => `tr-c${i}-${k}`;
    const num = (k, label, attrs, { cls = '', suffix = '' } = {}) => `<label class="tr-field${cls}" for="${id(k)}"><span>${label}</span>${suffix ? '<span class="tr-suffixed">' : ''}<input id="${id(k)}" type="number" data-c="${i}" data-k="${k}" value="${escapeHtml(String(c[k]))}" ${attrs} />${suffix ? `<span aria-hidden="true">${suffix}</span></span>` : ''}</label>`;
    const tier = tierOf(c);
    const pick = (k, note = '', off = () => false) => {
      const g = CAND_PICKS[k];
      const keys = Object.keys(g.keys).map(x => x.toUpperCase()).join(', ');
      return `<div class="tr-cand-pick tr-cand-pick-${k}" role="radiogroup" aria-labelledby="${id(k)}-l">
        <span class="tr-cand-pick-label" id="${id(k)}-l">${g.icon ? gameIcon(g.icon) : ''}${g.label}${note ? ` <em>${note}</em>` : ''}</span>
        <div class="tr-seg" title="Click, or type ${keys}">${g.opts.map(([v, t, full]) => `<label${full ? ` title="${full}"` : ''}><input type="radio" id="${id(k)}-${v}" name="${id(k)}" value="${v}" data-c="${i}" data-k="${k}"${String(c[k]) === v ? ' checked' : ''}${off(v) ? ' disabled' : ''}${full ? ` aria-label="${full}"` : ''} /><span>${t}</span></label>`).join('')}</div>
      </div>`;
    };
    const step = k => {
      const s = CAND_STEPS[k];
      return `<div class="tr-field tr-cand-step"><label for="${id(k)}">${gameIcon(s.icon)}${s.label}</label>
        <div class="tr-step"><button type="button" tabindex="-1" data-r-step="${i}:${k}:-1" aria-label="Less ${s.label}">−</button><input id="${id(k)}" type="number" data-c="${i}" data-k="${k}" value="${escapeHtml(String(c[k]))}" min="${s.min}" max="${s.max}" step="${s.step}" inputmode="numeric" /><button type="button" tabindex="-1" data-r-step="${i}:${k}:1" aria-label="More ${s.label}">+</button></div></div>`;
    };
    const traits = candTraits(c).sort((a, b) => a.name.localeCompare(b.name));
    return `<article class="tr-cand" id="tr-cand-${i}" aria-labelledby="tr-cand-h-${i}">
      <div class="tr-cand-head"><strong id="tr-cand-h-${i}">Candidate ${LETTERS[i]}</strong><span class="tr-badge tr-badge-train tr-cand-best">Best</span></div>
      ${pick('rarity', tier ? `<span data-rarity="${c.rarity}">${RARITY_NAME[c.rarity]}</span>` : '')}
      <label class="tr-field" for="${id('nat')}"><span>Nationality</span><select id="${id('nat')}" data-c="${i}" data-k="nat">${natOptions(c.nat, entry)}</select></label>
      <div class="tr-cand-who">
        ${pick('gender')}
        ${num('age', 'Age', 'min="18" max="45" step="1" inputmode="numeric" placeholder="18–45"', { cls: ' tr-cand-age' })}
      </div>
      <div class="tr-cand-stats">${CAND_STATS.map(step).join('')}</div>
      <div class="tr-cand-points" id="tr-cand-pts-${i}">${pointsHtml(c)}</div>
      ${pick('potential', tier ? `${RARITY_NAME[c.rarity]}: ${rangeText(tier.potential)}` : '', v => tier && (+v < tier.potential.min || +v > tier.potential.max))}
      <label class="tr-field" for="${id('trait')}"><span>Trait</span><select id="${id('trait')}" data-c="${i}" data-k="trait">
        <option value="">Not entered (the rarity's average)</option>${traits.map(t => `<option value="${t.code}"${c.trait === t.code ? ' selected' : ''}>${escapeHtml(t.name)}</option>`).join('')}</select></label>
      ${traitArgField(c, i, entry, id)}
      <div class="tr-cand-wage">
        ${num('wage', `${gameIcon('wage')}Wage /day`, 'min="0" step="any" inputmode="decimal"')}
        ${num('expect', `${gameIcon('negotiation')}Wage expectation`, `step="0.1" inputmode="decimal" class="${expectTone(c.expect)}"`, { suffix: '%' })}
      </div>
      <div class="tr-cand-res" id="tr-cand-res-${i}"></div>
    </article>`;
  }
  // A changed field that changes what the card offers: a rarity sets the
  // potential range and whether a negative trait can come, a gender the
  // gendered traits, a trait whether it names a good or a stat. Whatever no
  // longer fits is moved into range or cleared.
  function fitCand(c, k) {
    const tier = tierOf(c);
    if (k === 'rarity' && tier && numOrNull(c.potential) != null) c.potential = String(Math.min(tier.potential.max, Math.max(tier.potential.min, +c.potential)));
    if (c.trait && !candTraits(c).some(t => t.code === c.trait)) c.trait = '';
    if (k === 'trait' || !c.trait) c.traitArg = '';
  }
  const rerollsHtml = () => recruit.rerolls
    ? `Rerolled ${plural(recruit.rerolls, 'time')} today (${recruit.rerolls * 10} energy). <button type="button" class="tr-link" data-r-undo>Undo</button>`
    : 'No rerolls counted today.';

  // --- Where a hire goes ---
  // Who a paid hand deals doesn't depend on the company it is bought for,
  // and moving an employee is free: a hire can work in any company with a
  // free slot, or swap into a full one, the employee swapped out taking the
  // hand's company's slot. So a paid hand is worth what a new hire earns
  // where they are worth most, and each typed candidate is valued wherever
  // they could end up.

  // What each movable employee of another full, working company is worth
  // kept where they are (`here`) and moved into company `into` (`there`),
  // each { stay, days } in PP (a keep row's stay): the two sides of
  // swapping a new hire in for them. Worked out on the valuation workers
  // once per company, team, prices, day and value of energy.
  // { map: id -> { here, there }, pending }.
  let movesJob = null, movesMemo = { key: null, map: new Map() };
  function swapSides(into) {
    if (!team || !market?.ppValue || taken.size) return { map: new Map() };
    const alt = energyValue().value, pricer = prepareCardPricing();
    const key = JSON.stringify(['moves', into, objectId(team), objectId(market), alt, todayUtc(), plannerSettings(), pricer.generation]);
    if (movesMemo.key === key) return movesMemo;
    const employees = team.companies
      .filter(x => x.company._id !== into && !x.rosterMissing && !x.company.disabledAt && x.employees.length >= headcountCap(x.company))
      .flatMap(x => x.employees.filter(emp => canAct(emp, x) && !(Date.parse(emp.contractUntil) > Date.now()))
        .map(emp => ({ id: emp._id, company: x.company._id })));
    if (!employees.length) return (movesMemo = { key, map: new Map() });
    if (movesJob?.key !== key) {
      if (movesJob) pricer.cancel(movesJob.key);
      const job = { kind: 'keep', subjectId: `moves:${into}`, company: into, into, alt, employees };
      movesJob = { key, batch: pricer.request(key, [job], view.tab === 'hire' ? 0 : pricingRank('keep')) };
    }
    const { batch } = movesJob;
    if (batch.status === 'pending') return { map: new Map(), pending: true };
    const group = batch.status === 'done' ? batch.result.groups[0] : null;
    const map = new Map((group?.valid ? group.employees : []).filter(x => x.here?.stay != null && x.there?.stay != null).map(x => [x.id, x]));
    movesMemo = { key, map };
    return movesMemo;
  }

  // placements, kept per card while nothing it reads changes, so typing
  // into one card prices only that card.
  let placeMemo = { key: null, cards: new Map() };
  function placementsOf(c, entry, alt, places, sides) {
    const keep = keepRows();
    const key = JSON.stringify([actions.keepSessionKey, alt, entry.company._id, actions.placesKey, sides.key ?? null, !!sides.pending, actions.keepKey, !!keep.pending]);
    if (placeMemo.key !== key || placeMemo.cards.size > 30) placeMemo = { key, cards: new Map() };
    const card = JSON.stringify(CAND_FIELDS.map(k => c[k]));
    if (!placeMemo.cards.has(card)) placeMemo.cards.set(card, placements(c, entry, alt, places, sides, keep));
    return placeMemo.cards.get(card);
  }

  // A placement as words, from "worth most …": hired into `entry`, then
  // moved or swapped.
  function placeText(p, entry) {
    const co = x => `<strong>${escapeHtml(companyName(x.company))}</strong>`;
    return p.kind === 'here' ? `in ${co(entry)}`
      : p.kind === 'move' ? `in ${co(p.entry)}: hire them, then move them there`
      : `in ${co(p.entry)}: hire them, then swap them with ${escapeHtml(p.emp.name)}, who moves to ${co(entry)}`;
  }

  // The company whose hand is typed, folded: its slots, what a paid hand is
  // worth (the same wherever it's bought) and where a new hire is worth
  // most. Change lists the companies with a free slot by what a new hire is
  // worth there, then the full ones, with whoever Keep or replace would
  // replace there.
  let intoUi = { open: false, all: false };
  const intoPips = x => {
    const cap = headcountCap(x.company), n = Math.min(cap, x.employees.length);
    return `<span class="tr-into-pips" role="img" aria-label="${n} of ${cap} slots filled">${Array.from({ length: cap }, (_, k) => `<i class="${k < n ? 'on' : ''}"></i>`).join('')}</span>`;
  };
  const intoName = x => `<span class="tr-into-name"><i class="tr-into-dot" style="--co:${companyColour(x.company)}" aria-hidden="true"></i><span>${escapeHtml(companyName(x.company))}</span></span>`;
  const intoSub = (x, free = true) => `<span class="tr-into-sub">${productIcon(x.company.itemCode)}${intoPips(x)}${free ? `<span>${headcountCap(x.company) - x.employees.length} free</span>` : ''}${disabledTag(x.company)}</span>`;
  function hiringIntoHtml(entry, places) {
    const best = places.find(p => p.value != null);
    const { left, perDay } = scoutsLeft();
    const scout = !perDay ? '' : left ? `<span class="tr-badge tr-badge-train" title="Each of your Recruiters who works today scouts one hand a day for any of your companies, rolled as if you had 5 more Management levels. Your next Recruit is scouted, so the values here count its rarer candidates; it still costs its energy.">${left}/${perDay} ${perDay === 1 ? 'scout' : 'scouts'} left today</span>`
      : '<span class="tr-badge" title="Your Recruiters have scouted today\'s hands. Scouts refill at 00:00 UTC.">No scout left today</span>';
    const full = entry.employees.length >= headcountCap(entry.company);
    const value = full ? '<span class="tr-into-val tr-muted">Full</span>'
      : best ? `<span class="tr-into-val"><strong>${signedPP(best.value)} PP</strong><small>${best.scout != null ? 'scouted, ' : ''}rerolled to the bar, after its energy</small></span>` : '';
    const where = !full && best ? `<p class="tr-into-best">A new hire is worth most ${best.entry === entry ? 'in this company' : `in ${intoName(best.entry)}: hire them here, then move them there`}.</p>` : '';
    const head = `<div class="tr-into-head">
        <span class="tr-into-label" id="tr-into-l">Recruiting in</span>
        <span class="tr-into-who">${intoName(entry)}${intoSub(entry, !full)}${scout ? `<span class="tr-into-tags">${scout}</span>` : ''}</span>
        ${value}
        <button type="button" class="tr-into-toggle" data-r-toggle aria-expanded="${intoUi.open}" aria-controls="tr-into-list">${intoUi.open ? 'Close' : 'Change'}</button>
      </div>${where}`;
    if (!intoUi.open) return `<div class="tr-into" aria-labelledby="tr-into-l">${head}</div>`;
    const max = Math.max(1e-9, ...places.map(p => p.value ?? 0));
    const shown = intoUi.all ? places : places.slice(0, 5);
    const rows = shown.map((p, i) => `<button type="button" class="tr-into-row" data-r-into="${p.entry.company._id}" aria-pressed="${p.entry === entry}">
        <span class="tr-into-rank">${p.value == null ? '' : i + 1}</span>
        <span class="tr-into-who">${intoName(p.entry)}${intoSub(p.entry)}</span>
        <span class="tr-into-bar${p.value == null ? ' tr-into-none' : ''}" aria-hidden="true">${p.value == null ? '' : `<i style="width:${Math.max(2, Math.max(0, p.value) / max * 100).toFixed(1)}%"></i>`}</span>
        <span class="tr-into-num${p.value == null ? ' tr-into-note' : ''}">${p.value == null ? 'nobody works there' : `${signedPP(p.value)} PP`}</span>
      </button>`).join('');
    const keep = keepRows();
    const fullRows = team.companies.filter(x => !x.rosterMissing && x.employees.length >= headcountCap(x.company)).map(x => {
      const rows = keep.filter(r => r.entry === x && ['fire', 'replace'].includes(keepVerdict(r)));
      const pick = rows.find(r => keepVerdict(r) === 'fire') || rows.reduce((a, r) => !a || r.gain > a.gain ? r : a, null);
      const act = pick ? `<button type="button" class="tr-link" data-go-tab="keep" data-go-emp="${pick.emp._id}">Replace ${escapeHtml(pick.emp.name)} →</button>`
        : `<span class="tr-muted">${keep.pending ? 'Working out…' : 'nobody worth replacing'}</span>`;
      return `<div class="tr-into-row tr-into-full"><span class="tr-into-rank"></span><span class="tr-into-who">${intoName(x)}${intoSub(x, false)}</span><span class="tr-into-bar"></span><span class="tr-into-num tr-into-note">${act}</span></div>`;
    }).join('');
    return `<div class="tr-into" aria-labelledby="tr-into-l">${head}
      <div class="tr-into-list" id="tr-into-list">
        ${places.length ? `<p class="tr-into-cap">Companies with a free slot, by what a new hire is worth there, rerolling until one clears the bar, after the energy. Pick one to type the hand you paid for there.</p>${rows}` : '<p class="tr-into-cap">No company has a free slot.</p>'}
        ${places.length > shown.length ? `<button type="button" class="tr-link tr-into-more" data-r-all>Show all ${places.length}</button>` : ''}
        ${fullRows ? `<p class="tr-into-cap">Full: replace someone first</p>${fullRows}` : ''}
      </div></div>`;
  }

  // Hiring needs a free Break Room slot: a full company fires first
  // (Keep or replace), reloads, then hires into the slot. The form is
  // hidden until an account loads and is priced against its companies,
  // so it waits for the team.
  function renderRecruitForm() {
    if (!$recruit || !team) return;
    const entry = recruitEntry();
    if (recruit.company !== entry.company._id) {
      recruit.company = entry.company._id;
      saveRecruit();
    }
    const full = entry.employees.length >= headcountCap(entry.company);
    let body;
    if (entry.rosterMissing || taken.size) {
      body = `<p class="tr-warn">${entry.rosterMissing ? 'This employee list did not load.' : 'A training choice needs fresh game data.'} <button type="button" class="tr-link" data-reload>Reload</button> before comparing hires.</p>`;
    } else if (full) {
      const rows = keepRows().filter(r => r.entry === entry);
      const weakest = rows.reduce((a, r) => !a || r.gain > a.gain ? r : a, null);
      body = `<div class="tr-verdict muted"><span class="tr-verdict-take">${escapeHtml(companyName(entry.company))} is full</span>
        <small>A full company can't hire. Fire someone first, <button type="button" class="tr-link" data-reload>reload</button>, then type the candidates in here.${weakest ? ` Most worth replacing here: <button type="button" class="tr-link" data-go-tab="keep" data-go-emp="${weakest.emp._id}">${escapeHtml(weakest.emp.name)}</button> (${escapeHtml(keepWhy(weakest))}).` : ''}</small></div>`;
    } else {
      body = `<div id="tr-recruit-verdict"></div>
      <div class="tr-cands">${handOf(entry.company._id).map((c, i) => candCard(c, i, entry)).join('')}</div>
      <div class="tr-recruit-actions">
        <button type="button" data-r-rerolled title="Empties this company's cards and counts the reroll">I rerolled</button>
        <button type="button" data-r-clear title="Empties this company's cards">Clear</button>
        <span class="tr-recruit-rerolls" id="tr-recruit-rerolls">${rerollsHtml()}</span>
      </div>
      <p class="tr-muted tr-recruit-tip">Tip: you can type the card in with the keyboard. Tab moves between fields; C, U, R, E or L picks the rarity, M or F the gender, 5–9 or 0 (for 10) the Potential, and the arrow keys change a stat.</p>`;
    }
    const prefs = prefsHtml(hirePrefs(entry), 'Look for', ' tr-look-for');
    $recruit.innerHTML = `
      ${help('How candidates are valued', `<p>Each candidate is worth their output after wages until retirement and the toolboxes their Luck finds, plus their trait, their trainings and what they change for the coworkers' traits. ${toolboxHelp()} The happiness on the card lasts. What it has above 50 is their Personal morale, which never wears off. Each point of happiness above 50 adds 1% to output. Once hired, they also share what everyone in the company loses, such as to Employee tax.</p><p>Type in what the card shows. Wage expectation is the coloured % on the card: enter it, the wage per day, or both; either is enough. The rarity, from Common to Legendary, sets how many stat points a candidate has (each stat at least 1) and their Potential, and only Common and Uncommon candidates can have a negative trait, so the form checks the card against it. A trait or Potential not entered counts as the average a candidate of that rarity rolls. Specialist adds only when its good is the company's. Misogynist, Man Hater, Girl Power and Band of Brothers count the coworkers of each gender. Each training counts only what it earns beyond the same 10 energy spent elsewhere.</p><p>Each company has its own hand: Recruit there costs 10 energy for a hand of 3 candidates, hiring one of them is free, and Reroll all deals a new hand for 10 energy. Who is dealt doesn't depend on the company, and moving an employee is free, so each candidate is valued wherever they'd earn most: in the company you recruited in, moved on to another company with a free slot, or swapped into a full company for one of its employees, who then takes the slot you hired into. A swap counts what the swapped employee loses by moving. A move that pays on its own isn't counted for the candidate: it pays whoever you hire, and the plan report suggests it. Each place is charged what its slot would earn anyway for the days the hire holds it, so a long working life doesn't win on its own.</p><p>The bar is where rerolling stops paying: a new hand's best candidate beats it, on average, by less than what the reroll's energy would earn otherwise. It is measured in the company where a new hire is worth most. Each card's meter shows how many new hands' best candidates it beats, with the bar as a dashed line. Press I rerolled when you reroll: rerolls use up the day's spare energy, so later ones are priced higher and the bar falls.</p>`)}
      ${hiringIntoHtml(entry, hirePlaces())}
      ${prefs}
      ${body}`;
    if (!full) renderRecruitResult();
  }

  // --- Keep or replace ---
  // Firing frees a Break Room slot for a better hire. Keeping an employee
  // is worth the roster planner's projected profit plus remaining training
  // value, including what their leaving would cost the traits their
  // coworkers hold (a Rival losing his stronger coworker, a Cosmopolitan
  // a nationality). Their slot is worth the best of a fresh candidate set
  // in the company without them. A candidate must beat the bar: keeping
  // them, plus the hire's 10 energy. Firing costs coworkers nothing. So
  // look at the candidates before firing.

  // For the help texts: what a toolbox counts as on every tab, with the
  // money it comes to for the workforce loaded now.
  function toolboxHelp() {
    const value = team && market?.ppValue ? keepSessionOf(team, market, plannerSettings()).toolboxValue : 0;
    return `Luck finds toolboxes while an employee works. A toolbox counts as what its tool scraps earn when they are crafted into tools for your employees, plus the steel its tool saves when your employees use tools of its rarity${
      value > 0 ? `: ${value.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} money now` : ''}. Tools move freely between your employees and companies, so this counts your whole workforce. Tool scraps can't be sold, so the more toolboxes your companies find, the less each one counts for. This is the long-run value: it assumes your employees hold the tools your toolboxes can keep them in, not the tools they hold today.`;
  }
  // Panes left undrawn while hidden, drawn when opened.
  const stalePanes = new Set();
  const paneHidden = name => !!$shell.querySelector(`[data-pane="${name}"]`)?.hidden;
  // Yields to the browser (input, paint) without setTimeout's 4 ms clamp.
  const nextTask = () => new Promise(resolve => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); resolve(); }; c.port2.postMessage(0); });
  // Redraws queued after a change, one per task so the page answers in
  // between. A part queued again before it runs is drawn once, with the
  // latest data.
  const RENDERS = {
    team: () => renderTeam(),
    result: () => renderResult(),
    fire: () => renderFire(),
    side: () => { if (!$pick.hidden) renderSide(); },
    // The candidate form keeps what's typed; only the full-company view and
    // the open company list, which name keep verdicts, redraw when they land.
    recruit: () => { const entry = recruitEntry(); if (intoUi.open || entry.employees.length >= headcountCap(entry.company)) renderRecruitForm(); },
    recruitForm: () => renderRecruitForm(),
    recruitResult: () => renderRecruitResult(),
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

  const utcTime = d => `${d.toISOString().slice(11, 16)} UTC`;
  const VERDICT = { fire: 'Fire', later: 'Fire later', replace: 'Replace', close: 'Close', keep: 'Keep' };
  const capitalised = text => text.charAt(0).toUpperCase() + text.slice(1);

  const $fire = document.getElementById('tr-fire-body');
  // Keep or replace for the selected employee: keeping them against what
  // replacing them is worth (use case 3), then a line on the whole team.
  function renderFire() {
    if (!$fire) return;
    if (team && paneHidden('keep')) { stalePanes.add('keep'); return; }
    stalePanes.delete('keep');
    if (!team) { $fire.innerHTML = '<p class="tr-muted">Load your employees above to see who is worth keeping.</p>'; return; }
    if (!market?.ppValue) { $fire.innerHTML = pricesNote(); return; }
    if (taken.size) { $fire.innerHTML = '<p class="tr-warn">You recorded a training choice. Reload from the game before comparing replacements.</p>'; return; }
    if (findEmployee(input.pick)?.emp.pendingTraining) { $fire.innerHTML = '<p class="tr-warn">Choose the waiting training card, then reload before deciding whether to replace this employee. You\'ve already paid for that training.</p>'; return; }
    const sel = findEmployee(input.pick);
    if (sel && !canAct(sel.emp, sel.entry)) { $fire.innerHTML = idleNote(sel, 'Keep or replace compares them'); return; }
    const rows = keepRows();
    const act = rows.filter(r => ['fire', 'replace'].includes(keepVerdict(r)));
    const r = rows.find(x => x.emp._id === input.pick);
    if (!r && rows.pending) { $fire.innerHTML = `<div class="tr-refine" role="status"><span>Working out who is worth keeping…</span>${EmployeeAssignments.busyBar()}</div>`; return; }
    if (!r) { $fire.innerHTML = `<p class="tr-muted">${escapeHtml(actions.keepReasons.get(input.pick) || 'Choose an employee with a complete roster and verified stats.')}</p>`; return; }
    const { emp, entry } = r;
    const v = keepVerdict(r);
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
      ...(emp.happinessBreakdown?.quitChance > 0 ? ['<span class="tr-warn">Unhappy enough to quit.</span>'] : []),
      ...r.keep.warnings.map(note => `<span class="tr-warn">${escapeHtml(note)}</span>`),
      ...r.keep.coverage.map(note => escapeHtml(note)),
      ...(r.keep.unpriced.length ? [`${escapeHtml(r.keep.unpriced.map(traitName).join(', '))} not priced.`] : []),
    ];
    const harmAfter = fireOnly(r) ? typicalHireHarm(entry, emp) : [];
    const steps = v === 'keep' ? '' : fireOnly(r) ? `<ol class="tr-keep-steps">
        <li>Fire ${name} in the game${r.from ? ` <span class="tr-warn">(from ${utcTime(r.from)}, as they were hired under 12 hours ago)</span>` : ''}.</li>
        <li>Leave the slot empty: a new hire there would lose about ${signedPP(lose)} PP, even rerolling to the bar${harmAfter.length ? `, holding back ${escapeHtml(harmAfter.join(', '))} too` : ''}.</li>
      </ol>` : `<ol class="tr-keep-steps">
        <li>${v === 'later' ? `Keep ${name} until ${when}, then fire them` : `Fire ${name}`} in the game${r.from ? ` <span class="tr-warn">(from ${utcTime(r.from)}, as they were hired under 12 hours ago)</span>` : ''}. A full company can't hire, so the slot has to be free first.</li>
        <li><button type="button" class="tr-link" data-reload>Reload</button>. ${companyLinkHtml(entry.company)} then shows a free slot.</li>
        <li>Recruit there (10 energy for a hand of 3; hiring from it is free) and type the candidates into <button type="button" class="tr-link" data-go-tab="hire" data-go-company="${entry.company._id}">Hire</button>. Reroll all until one clears the bar: ${escapeHtml(runText(r.run).replace(/^Recruit and /, ''))}.</li>
      </ol>`;
    const m = plannedMove(emp._id), to = m && team.companies.find(x => x.company._id === m.to);
    const compare = `<button type="button" class="tr-link" data-go-tab="assignments" data-go-emp="${emp._id}">`;
    const move = v === 'keep' ? ''
      : plan?.running ? `<p class="tr-calc-sub">The planner is still checking whether moving ${name} beats replacing them.</p>`
      : m ? `<p class="tr-keep-move"><strong>Move them first.</strong> The planner would move ${name}${to ? ` to ${companyLinkHtml(to.company)}` : ''}. Moving is free and changes this verdict, so check again after the move. ${compare}See the move</button></p>`
      : plan ? `<p class="tr-calc-sub">The planner found no better company for ${name}.</p>`
      : `<p class="tr-calc-sub">${compare}Compare assignments</button> to see whether moving ${name} beats replacing them.</p>`;
    const prefs = v === 'keep' || fireOnly(r) ? '' : prefsHtml(hirePrefs(entry, emp), 'When you hire their replacement, look for');
    const top = act[0];
    const team_ = act.length
      ? `${plural(act.length, 'employee')} marked Fire or Replace.${top && top !== r ? ` Most worth ${fireOnly(top) ? 'firing' : 'replacing'}: <button type="button" class="tr-link" data-go-tab="keep" data-go-emp="${top.emp._id}">${escapeHtml(top.emp.name)}</button> (${escapeHtml(keepWhy(top))}).` : ''}`
      : `Nobody needs replacing. The closest is ${rows[0] === r ? 'this employee' : `<button type="button" class="tr-link" data-go-tab="keep" data-go-emp="${rows[0].emp._id}">${escapeHtml(rows[0].emp.name)}</button>`}: ${rankText(rows[0])}.`;
    $fire.innerHTML = `
      ${help('How this is worked out', `<p><strong>Keeping</strong> counts what the employee will still earn you before retirement: their work after wages, the toolboxes they find, their traits, their trainings left, and what their traits do for coworkers. ${toolboxHelp()}</p><p><strong>Replacing</strong> counts Recruit in this company (10 energy for a hand of 3, and hiring from it is free), then Reroll all until a candidate clears the bar, as Hire advises: the candidate you'd likely hire, less the energy, each 10 priced at what it would earn otherwise, and less the days the slot stands empty when the rerolls go on past today (cheaper than giving up trainings when your spare energy runs out). Firing costs nothing else. The replacement is valued in this company; once you type the real hand, Hire also checks moving them to another company or swapping them into one.</p><p>Both sides allow for how long each person holds the slot, at what a slot earns rerolling to the bar. Someone who retires sooner frees it sooner for the next hire, so a long career is only worth what it earns above that. So with rerolls priced at today's value of energy a new hire comes to about 0 over the slot's earnings, and less once rerolls cost more, as the day's energy runs out; keeping someone gains what they earn above the slot's earnings.</p><p><strong>Replace</strong>: they're below the bar for a new hire here by more than one reroll's price (what its 10 energy would earn otherwise). <strong>Close</strong>: within one reroll's price of the bar, either side. <strong>Fire</strong>: they cost more than they earn. <strong>Fire later</strong>: they earn more than they cost until a set day, often when a coworker retires, and less after it, so firing them that day beats both firing them now and keeping them.</p>`)}
      ${rows.pending ? `<div class="tr-refine" role="status"><span>Updating for your latest change…</span>${EmployeeAssignments.busyBar()}</div>`
        : '<div class="tr-refine is-done" role="status"><span>Up to date.</span><div class="tr-refine-bar" aria-hidden="true"></div></div>'}
      <div class="tr-verdict tr-keep-${v}"><span class="tr-verdict-take">${VERDICT[v]}${v === 'close' ? ' call' : ''}</span><small>${why}</small>
        ${r.from ? `<small class="tr-warn">Just hired, so you can fire them from ${utcTime(r.from)}.</small>` : ''}</div>
      <div class="tr-keep-cols">
        <section><h4>Keeping ${name}</h4><ul class="tr-cand-parts">
          ${part('Work until retirement', r.keep.output, 'after wages, with their traits')}
          ${part('Trainings left', r.keep.potential, r.left ? `${r.left} left` : 'none left')}
          ${part('Effect on coworkers', -r.leaving.value, holds && r.leaving.value > 0 ? `they hold back ${harmText(r)}` : r.leaving.notes.length ? `lost if they go: ${r.leaving.notes.join(', ')}` : '')}
          ${part('Less what the slot earns anyway', -r.held, `over their ${plural(r.days, 'working day')}`)}
          <li class="tr-keep-sum"><span>Gain from keeping</span><strong>${signedPP(r.surplus)} PP</strong></li>
          ${r.leave ? `<li class="tr-keep-sum"><span>Gain from keeping them until ${utcDay(r.leave.at)} only</span><strong>${signedPP(r.leave.surplus)} PP</strong></li>` : ''}</ul></section>
        <section><h4>Replacing ${name}</h4><ul class="tr-cand-parts">
          <li><span>A new hire, rerolled to the bar <em>${r.slots} candidates a hand</em></span><strong>${signedPP(r.run.gross)}</strong></li>
          ${part('Less what the slot earns anyway', -r.fresh.rate * r.run.days, `over their ${Math.round(r.run.days)} working days`)}
          ${part('Less the energy', -r.run.energy, `${runText(r.run)}, each 10 at what it would earn otherwise`)}
          ${part('Less the days the slot stands empty', -r.fresh.rate * r.run.empty, `${r.run.empty < 0.05 ? 'rarely a day past today' : `${r.run.empty < 0.95 ? `about ${r.run.empty.toFixed(1)} of a day` : `about ${plural(Math.round(r.run.empty), 'day')}`} past today on average`}, at what the slot earns`)}
          <li class="tr-keep-sum"><span>Gain from replacing</span><strong>${signedPP(Math.abs(r.run.value) < 0.05 ? 0 : r.run.value)} PP</strong></li></ul></section>
      </div>
      <div class="tr-keep-odds">
        <div class="tr-meter" role="img" aria-label="${name} is better than the best of ${odds(1 - r.chance)} of new hands; the bar is at ${odds(1 - r.cleared)}" style="--bar:${((1 - r.cleared) * 100).toFixed(1)}%"><b></b><i style="left:${((1 - r.chance) * 100).toFixed(1)}%"></i></div>
        <div class="tr-meter-cap"><span>${name}: better than the best of ${odds(1 - r.chance)} of new hands</span>${r.chance <= r.cleared ? '<span class="tr-pos">clears the bar</span>' : `<span>the bar is at ${odds(1 - r.cleared)}</span>`}</div>
        ${notes.length ? `<p>${notes.join(' ')}</p>` : ''}</div>
      ${move}
      ${steps}
      ${prefs}
      <p class="tr-calc-sub">${team_}</p>
      `;
  }

  function renderRecruitResult() {
    const $verdict = document.getElementById('tr-recruit-verdict');
    if (!$verdict) return;
    if (!market?.ppValue) { $verdict.innerHTML = market ? pricesNote() : '<div class="tr-verdict muted">Loading prices…</div>'; return; }
    const entry = recruitEntry();
    const cands = handOf(entry.company._id);
    const alt = energyValue();
    const places = hirePlaces();
    const sides = swapSides(entry.company._id);
    const options = cands.map(c => candMissing(c).length ? [] : placementsOf(c, entry, alt.value, places, sides));
    // Candidates compare by surplus against new hands, and the best against
    // the bar to reroll to (handVerdict).
    const hand = handVerdict(cands, entry, { alt: alt.value, places, sides, options });
    const { ready, fresh, run, prices, reachable } = hand;
    // Where a pick sits among new hands' best candidates, 0 to 1.
    const rankOf = s => hand.rank(s);
    const pct = p => `${Math.round(p * 100)}%`;
    const part = (label, x, note = '') => Math.abs(x) < 0.5 && !note ? '' : `<li><span>${label}${note ? ` <em>${escapeHtml(note)}</em>` : ''}</span><strong>${signedPP(x)}</strong></li>`;
    cands.forEach((c, i) => {
      const $card = document.getElementById(`tr-cand-${i}`);
      const $res = document.getElementById(`tr-cand-res-${i}`);
      $card.classList.remove('best');
      const x = ready.find(r => r.i === i);
      if (!x || !fresh) { const need = candMissing(c); $res.innerHTML = need.length ? `<small class="tr-muted">Still to enter: ${escapeHtml(need.join(', '))}.</small>` : ''; return; }
      const { p } = x, v = p.v;
      const days = EC.workingDays({ age: numOrNull(c.age) });
      const wagePct = Math.round((v.reading - 1) * 1000) / 10;
      const wageText = `Wage expectation ${wagePct > 0 ? '+' : wagePct < 0 ? '−' : ''}${Math.abs(wagePct)}%`;
      // The card's happiness, less what everyone in the company loses for good.
      const shown = +c.happiness, loss = Math.round(shown - v.happiness);
      const there = p.kind === 'here' ? 'this' : 'that';
      const happyText = loss >= 1 ? `happiness ${Math.round(v.happiness)} there (${shown} on the card, less ${loss} that everyone in ${there} company loses, such as to Employee tax)` : `happiness ${Math.round(v.happiness)}`;
      const money = moneyOf(v.total);
      const at = rankOf(x.s), bar = reachable ? rankOf(run.bar) : null;
      const meter = `<div class="tr-meter" role="img" aria-label="Better than the best of ${pct(at)} of new hands${bar == null ? '' : `; the bar is at ${pct(bar)}`}"${bar == null ? '' : ` style="--bar:${(bar * 100).toFixed(1)}%"`}>${bar == null ? '' : '<b></b>'}<i style="left:${(at * 100).toFixed(1)}%" data-rarity="${c.rarity}"></i></div>
        <div class="tr-meter-cap"><span>Better than the best of ${pct(at)} of new hands</span>${bar == null ? '' : x.s >= run.bar ? '<span class="tr-pos">clears the bar</span>' : '<span>below the bar</span>'}</div>`;
      const gain = x.here ? p.s - x.here.s : 0;
      const where = p.kind === 'here' ? '' : `<div class="tr-cand-place">Worth most ${placeText(p, entry)}${gain >= 0.5 ? ` (<span class="tr-pos">${signedPP(gain)} PP</span> over keeping them in ${escapeHtml(companyName(entry.company))})` : ''}.</div>`;
      const arg = c.trait && c.traitArg ? argText({ code: c.trait, arg: c.traitArg }) : '';
      $res.innerHTML = `
        <div class="tr-cand-total"><strong class="${v.total < 0 ? 'tr-neg' : ''}">${signedPP(v.total)} PP</strong>${money ? ` <span class="tr-muted">≈ ${money}</span>` : ''}</div>
        ${where}
        ${meter}
        <details class="tr-cand-why"><summary>Breakdown${p.kind === 'here' ? '' : `, in ${escapeHtml(companyName(p.entry.company))}`}</summary><ul class="tr-cand-parts">
          ${part('Output after wages', v.output)}
          ${part('Trait', v.trait, c.trait ? `${traitName(c.trait)}${arg}` : `average ${RARITY_NAME[c.rarity]} roll`)}
          ${part('Trainings', v.potential, numOrNull(c.potential) != null ? `potential ${c.potential}` : `average ${RARITY_NAME[c.rarity]} potential`)}
          ${part('Coworkers\' traits', v.coworkers.value, v.coworkers.notes.join(', '))}
          ${p.kind === 'swap' ? part(`${escapeHtml(p.emp.name)} moving to ${escapeHtml(companyName(entry.company))}`, p.swap, 'what they lose by moving, each slot\'s earnings taken off') : ''}
          ${part('Less the slot\'s own earnings', x.s - v.total - p.swap, `${plural(days, 'working day')} at what a slot earns`)}
          <li class="tr-keep-sum"><span>Against new hands <em>what the meter ranks</em></span><strong>${signedPP(x.s)} PP</strong></li>
        </ul>
        <small class="tr-muted">${escapeHtml(wageText)} · ${escapeHtml(happyText)} · works ${PLACE_TEXT[v.place] || 'there'}</small></details>`;
    });

    if (!ready.length || !fresh) { $verdict.innerHTML = '<div class="tr-verdict muted">Enter each candidate\'s rarity, age, wage, nationality and stats to compare them.</div>'; return; }
    const best = hand.best;
    if (best.p.v.total >= 0) document.getElementById(`tr-cand-${best.i}`).classList.add('best');
    const name = `Candidate ${LETTERS[best.i]}`;
    let take, why;
    if (hand.take === 'reroll') {
      const n = hand.n;
      take = 'Reroll (10 energy)';
      why = `${ready.length > 1 ? 'None of these candidates clears' : `${name} doesn't clear`} the bar, a candidate better than the best of ${pct(rankOf(run.bar))} of new hands. Reroll until one does: about ${plural(n, 'reroll')}${overDays(run.empty)} (${n * 10} energy).`;
    } else if (hand.take === 'empty') {
      take = 'Leave the slot empty';
      why = 'None of these candidates would earn more than they cost, and a reroll is unlikely to find one who does by enough to pay for it.';
    } else {
      const then = best.p.kind === 'move' ? `, then move them to ${escapeHtml(companyName(best.p.entry.company))}`
        : best.p.kind === 'swap' ? `, then swap them with ${escapeHtml(best.p.emp.name)} in ${escapeHtml(companyName(best.p.entry.company))}` : '';
      take = `Hire ${name}${then}`;
      why = `${ready.length > 1 ? `${name} is the best of these candidates and clears` : `${name} clears`} the bar: better than the best of ${pct(rankOf(best.s))} of new hands, against ${pct(rankOf(run.bar))} to clear it.`;
      if (best.p.kind !== 'here' && best.here) why += ` They're worth ${signedPP(best.p.s - best.here.s)} PP more there than kept in ${escapeHtml(companyName(entry.company))}.`;
    }
    const gender = hirePrefs(entry).find(x => x.want === 'a woman' || x.want === 'a man');
    const missing = gender && !ready.some(x => cands[x.i].gender === (gender.want === 'a woman' ? 'female' : 'male'));
    if (missing) why += ` This company would do better with ${gender.want} (because of ${escapeHtml(gender.why.split(': ').slice(1).join(': '))}), and none of these candidates is one.`;
    const swaps = sides.pending ? ' Swaps into full companies are still being worked out.' : '';
    const note = `Each reroll is priced at what its 10 energy would earn otherwise: your spare energy's own work first, then the trainings it would pay for, least valuable first (the next reroll's ${signedPP(nextPrice(prices))} PP). When that gets dear, rerolling can wait for tomorrow's spare energy instead, the slot empty for the day (${signedPP(fresh.rate)} PP a day). So the bar falls as rerolls use up today's energy, and when energy is scarce.${swaps}`;
    $verdict.innerHTML = `<div class="tr-verdict${best.p.v.total < 0 ? ' muted' : ''}"><span class="tr-verdict-take">${take}</span><small>${why}</small></div>
      <p class="tr-calc-sub">${note}</p>`;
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
  // dir 0 uses the sort's first direction; a second click on its column flips it.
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
  // what it does to output (1% a point away from 50). Below 30 they may quit.
  function happinessCell(emp) {
    const hb = emp.happinessBreakdown;
    if (!hb || typeof hb.value !== 'number') return '<span class="tr-muted">—</span>';
    const out = Math.round(hb.value - 50);
    const parts = (hb.contributions || []).map(c => `<li><span>${escapeHtml(happinessCause(c))}${c.until ? ` <em>until ${escapeHtml(utcDay(c.until))}</em>` : ''}</span><strong class="${c.delta < 0 ? 'tr-neg' : 'tr-pos'}">${c.delta > 0 ? '+' : '−'}${fmtNum(Math.abs(c.delta))}</strong></li>`);
    // Loyal halves losses; the game reports what it saved as `mitigated`.
    if (hb.mitigated > 0) parts.push(`<li><span>Loyal <em>half of losses</em></span><strong class="tr-pos">+${fmtNum(hb.mitigated)}</strong></li>`);
    return `<div class="tr-happy${hb.value < 30 ? ' low' : ''}"><strong>${fmtNum(hb.value)}</strong> <span class="tr-muted">${out >= 0 ? '+' : '−'}${Math.abs(out)}% output</span>
      ${hb.value < 30 ? '<span class="tr-warn">Below 30: may quit</span>' : ''}
      ${parts.length ? `<ul class="tr-happy-parts">${parts.join('')}</ul>` : ''}</div>`;
  }
  const fmtNum = v => Number.isInteger(v) ? String(v) : v.toFixed(1);
  const utcDay = iso => { const d = new Date(iso); return `${d.toISOString().slice(5, 10).replace('-', '/')} ${utcTime(d)}`; };

  // Each trait with its effect written out, not only in a tooltip.
  function traitList(emp) {
    const list = (emp.traits || []).map(t => t.revealed === false
      ? '<li class="tr-pol-hidden"><strong>Hidden trait</strong><span>Training reveals it.</span></li>'
      : `<li class="tr-pol-${EC.TRAIT[t.code]?.polarity || 'mixed'}"><strong>${escapeHtml(traitName(t.code) + argText(t))}</strong><span>${escapeHtml(traitDescription(t.code))}</span></li>`);
    return list.length ? `<ul class="tr-trait-list">${list.join('')}</ul>` : '<span class="tr-muted">None</span>';
  }

  function renderEmployees() {
    if (!team) return;
    if (paneHidden('employees')) { stalePanes.add('employees'); return; }
    stalePanes.delete('employees');
    const verdicts = new Map(keepRows().map(r => [r.emp._id, keepVerdict(r)]));
    const topTrain = trainTagged();
    const nextOf = new Map(feedRows().filter(r => r.kind === 'train').map(r => [r.emp._id, r]));
    const rows = team.companies.flatMap(entry => entry.employees.map(emp => {
      const p = productFor(entry.company.itemCode);
      return {
        emp, entry, next: nextOf.get(emp._id),
        profit: empProfit(emp, entry, p),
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
    const stat = (emp, k) => {
      const base = statShown(k, emp.base?.[k] ?? 0), total = statShown(k, emp.breakdown?.[k]?.total ?? emp.base?.[k] ?? 0), diff = total - base;
      return `${base}${diff ? `<span class="${diff < 0 ? 'tr-neg' : 'tr-pos'}">${diff > 0 ? '+' : '−'}${Math.abs(diff)}</span>` : ''}`;
    };
    const body = shown.map(({ emp, entry, next, profit, left }) => {
      const toRetire = EC.workingDays(emp);
      const status = pendingHand(emp) ? 'hand waiting' : doneToday(emp) ? 'trained today' : '';
      return `<tr style="--co:${companyColour(entry.company)}">
        <td data-label="Employee"><strong>${employeeLink(emp)}</strong><small>${companyLinkHtml(entry.company)}</small>
          <span class="tr-badges">${flagsOf(emp, entry, verdicts, topTrain)}</span></td>
        <td data-label="Age" class="num">${emp.age}<small>${toRetire > 0 ? `${plural(toRetire, 'day')} left` : 'retiring'}</small></td>
        <td data-label="Prod" class="num">${stat(emp, 'production')}</td>
        <td data-label="Personal morale" class="num">${stat(emp, 'responsibility')}</td>
        <td data-label="Luck" class="num">${stat(emp, 'luck')}</td>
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
  const moneyFmt = v => v == null ? '—' : (v < 0 ? '−' : '') + Math.abs(v).toFixed(3);

  const tile = (label, value, sub = '', id = '', tone = '') => `<div class="tr-tile"${id ? ` id="${id}"` : ''}><span>${label}</span><strong${tone ? ` class="${tone}"` : ''}>${value}</strong>${sub ? `<em>${sub}</em>` : ''}</div>`;
  // Money a day in the game's currency, signed and coloured: green coming in, red going out.
  const perDay = v => `${v < 0 ? '−' : '+'}₿${Math.abs(v).toFixed(3)}/day`;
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
    const ready = market && shown && !shown.running && shown.products;
    const list = ready ? EmployeeProducts.rows(team.companies.map(x => ({ id: x.company._id, product: x.company.itemCode, disabled: !!x.company.disabledAt })), shown, market) : null;
    stalePanes.delete('products');
    const heading = `<div class="tr-section-heading"><h3 class="tr-pane-title">Products</h3>${help('How a switch is judged', `<p>A company can switch to any other good for ${market?.changeItemCost ?? 5} concrete. The planner compares every good for every company, each with the moves, swaps and tool changes that go with re-tooling it, using the full employee model: saved specialisation per good, Specialist, Craftsman and Laborer, tools, coworkers, wages and retirement. The planner can switch a company again if a better good turns up once others have moved.</p><p><strong>Win at both prices:</strong> the planner recommends a switch only if the plan still gains at the worse of today's margin (recent trades) and the game's slower average, after the planner's minimum gain. <strong>Spike: hold</strong> means a good pays at today's prices only, and its margin is far above the game's average, so it may soon drop.</p><p><strong>Gain / day</strong> is the switch's extra profit over the plan's horizon, net of the concrete, with today's prices first and the game's below. A move or swap that would pay on its own keeps its own gain, so the switch has to pay on top of it, at both prices. <strong>Payback</strong> is the concrete over the gain a day at the worse price. <strong>Break-even</strong> is the share of the old good's margin per PP the new good must keep for the switch to pay.</p><p>The planner measures each switch's gain when it takes the switch, after the moves it took before. Later moves can change a company's figures, so the step values on the plan report can split the same gain differently.</p><p><strong>What a switch loses:</strong> the game saves specialisation per good and it never decays, so employees resume the new good's saved days and regain 1% a day (2% with Quick Study). Tools stay equipped. Specialist only works on their own good. The planner changes nothing in the game.</p>`)}</div>`;
    const searching = !!planRunning();
    const busy = text => `<div class="tr-refine" role="status"><span>${text}</span>${EmployeeAssignments.busyBar()}</div>`;
    if (!market || !shown) { $body.innerHTML = `${heading}${searching ? busy('The planner is comparing products with employee moves…') : '<p class="tr-muted">Loading prices and the plan…</p>'}`; return; }
    if (!shown.products) { $body.innerHTML = `${heading}<p class="tr-warn">Concrete has no recent price, so the planner couldn't cost or compare product switches. <button type="button" class="tr-link" data-reload>Retry</button></p>`; return; }
    const entry = id => team.companies.find(x => x.company._id === id);
    const emps = new Map(team.companies.flatMap(x => x.employees.map(e => [e._id, { name: e.name, company: x.company._id }])));
    const today = id => {
      const hourly = companyProfit(entry(id));
      return hourly == null ? null : hourly * 24;
    };
    const out = EmployeeProducts.render(list, shown, {
      esc: escapeHtml, productIcon, productName, perDay, tile, money: v => `₿${v.toFixed(3)}`, margin: v => `₿${v.toFixed(4)}`,
      company: id => companyLink(entry(id).company), companyName: id => entry(id) ? companyName(entry(id).company) : 'another company',
      colour: id => companyColour(entry(id).company), employee: id => emps.get(id) || null, today,
    });
    const stale = shown !== currentPlan();
    $body.innerHTML = `${heading}${stale ? busy(searching ? 'The planner is comparing products again. The last results stay below until it finishes.' : 'Waiting to compare again. The last results stay below until it does.') : ''}
      <div${stale ? ' class="tr-products-stale"' : ''}>${out.html}${shown.cancelled ? '<p class="tr-warn">The search was cut short, so a finished one may find more.</p>' : ''}</div>`;
  }

  // --- Managers ---
  // Price each company at recent trade margins, with the game's prices for comparison.
  function managerRows() {
    const rows = team.companies.map(entry => {
      const { company, manager: contract, productionPerPoint } = entry;
      const known = contract !== undefined && productionPerPoint != null;
      const args = { productionPerPoint, contract, enabled: !company.disabledAt, levels: market?.managementLevels || undefined };
      const price = margin => known && margin != null ? ManagerCore.companyValue({ ...args, marginPerPP: margin }) : null;
      const row = price(productFor(company.itemCode)?.perPP);
      const band = market?.managerRates;
      const advice = contract === null && row ? ManagerCore.hireAdvice({ breakEvenRate: row.breakEvenRate, band }) : null;
      const offer = contract === null && row && entry.managerOffer
        ? ManagerCore.offerCheck({ offer: entry.managerOffer, breakEvenRate: row.breakEvenRate, band, levels: args.levels }) : null;
      const action = contract && row ? ManagerCore.managerAdvice({ row, contract, band }) : null;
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
    const placeable = rows.filter(r => r.row && !r.contract?.isInactive);
    const companies = placeable.map(r => ({ id: r.entry.company._id, breakEvenRate: r.row.breakEvenRate }));
    const managers = placeable.filter(r => r.contract).map(r => ({ id: r.contract.user, points: r.row.points, rate: r.contract.rateManagement, company: r.entry.company._id }));
    const byManager = new Map(rows.filter(r => r.contract).map(r => [r.contract.user, r]));
    for (const group of ManagerCore.placementAdvice({ managers, companies })) {
      if (!group.worth) continue;
      const members = group.managers.map(id => byManager.get(id));
      const instead = members.reduce((a, r) => a + (['replace', 'fire'].includes(r.action?.verdict) ? r.action[r.action.verdict].gain : 0), 0);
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
  const losing = r => r.row?.profitDay < 0;
  const rateFmt = v => `₿${v.toFixed(4)}`;
  // A rate to type into the offer form: every decimal it has, 4 at least.
  const rateExact = v => `₿${Math.round(v * 1e4) === v * 1e4 ? v.toFixed(4) : String(Math.round(v * 1e6) / 1e6)}`;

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
  const pts = n => `${n} point${n === 1 ? '' : 's'}`;
  // A vacant company: the open offer if there is one, else hiring advice.
  function vacancyNote({ advice, offer }) {
    if (offer) {
      const low = offer.lowMin ? `<span class="tr-badge tr-badge-close" title="A manager with fewer points can take it first, and earns you less">Low minimum</span>` : '';
      return `<small>Offer open: ${rateExact(offer.rate)}, min ${pts(offer.minPoints)}${offer.citizenship ? citizensOnly(offer.citizenship) : ''}</small><span class="tr-badges">${OFFER_BADGE[offer.status]}${low}</span>`;
    }
    if (!advice) return '';
    if (advice.rate != null && !advice.worth) return `<span class="tr-badges">${SMALL_BADGE}</span>`;
    return `<span class="tr-badges">${HIRE_BADGE[advice.verdict]}</span>${advice.rate != null
      ? `<small>Post ${rateExact(advice.rate)}, min ${pts(advice.minPoints)}</small>` : ''}`;
  }
  const SMALL_BADGE = `<span class="tr-badge" title="It would earn under ₿${ManagerCore.CHURN.minGain}/day once prices move ${ManagerCore.CHURN.priceU * 100}%">Not worth posting</span>`;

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
    const where = id => escapeHtml(companyName(team.companies.find(x => x.company._id === id).company));
    const text = group.steps.map(s => s.action === 'swap' ? `Swap ${managerName(s.a)} and ${managerName(s.b)}` : `Move ${managerName(s.manager)} to ${where(s.to)}`);
    const swap = group.steps.every(s => s.action === 'swap');
    return `<span class="tr-badges"><span class="tr-badge tr-badge-train" title="Each keeps their own pay. A move works during the 24 h lock, and anyone moved can resign straight afterwards">${swap ? 'Swap' : 'Move'}</span></span>
      <small>${text.join(', then ')}: ${perDay(group.gain)}</small>`;
  }
  // What to do with the company the move leaves empty.
  function afterMoveNote({ afterMove: a }) {
    if (!a) return '';
    if (a.rate != null && a.worth) return `<small>Then post ${rateExact(a.rate)}, min ${pts(a.minPoints)} here: ${perDay(a.profitMin)}</small>`;
    return `<small>Then leave it empty, because ${a.verdict === 'lose' ? 'a hire here would lose money' : a.verdict === 'idle' ? 'a manager would add nothing' : 'a hire here would earn too little to be worth posting'}</small>`;
  }
  function verdictNote({ action, row }) {
    const { verdict, cut, replace, fire } = action;
    if (verdict === 'cut') return `<span class="tr-badges"><span class="tr-badge tr-badge-close" title="Change the rate in the game. The manager has to accept, and may quit instead">Cut pay</span></span>
      <small>Ask ${rateExact(cut.rate)}: ${perDay(cut.gain)}. They may refuse or quit.</small>`;
    if (verdict === 'replace') return `<span class="tr-badges"><span class="tr-badge tr-badge-replace" title="A market hire at ${pts(replace.minPoints)} earns ${perDay(replace.profit)}, against ${perDay(row.profitDay)} now. Assumes the slot sits empty about ${replace.gapHours} h while the offer fills">Replace</span></span>
      <small>Post ${rateExact(replace.rate)}, min ${pts(replace.minPoints)}${after(replace.availableAt)}: ${perDay(replace.gain)}, ~${replace.gapHours} h empty</small>`;
    if (verdict === 'fire') return `<span class="tr-badges"><span class="tr-badge tr-badge-fire" title="No rate the market allows makes a manager pay here">Fire</span></span><small>Saves ${perDay(fire.gain).slice(1)}${after(fire.availableAt)}</small>`;
    return '';
  }

  function managerFlags({ contract, row }) {
    if (!contract) return '';
    const locked = Date.parse(contract.lockedUntil) > Date.now();
    return [
      row && losing({ row }) ? '<span class="tr-badge tr-badge-fire">Loses money</span>' : '',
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
          : `<strong>${escapeHtml(entry.managerUser?.username || 'Unknown')}</strong><small>${row?.points ?? ManagerCore.pointsFromLevel(contract.managementLevel, market.managementLevels || undefined)} points · +${contract.productionBonusPercent}%</small>${actionNote(r)}`;
      const money = (v, cls = '') => row && contract ? `<span class="${cls}">${perDay(v)}</span>` : dash;
      return `<tr style="--co:${companyColour(entry.company)}">
        <td data-label="Company"><strong>${companyLink(entry.company)}</strong><small>${productIcon(entry.company.itemCode)} ${escapeHtml(productName(entry.company.itemCode || '?'))}${entry.company.disabledAt ? ' · disabled' : ''}</small></td>
        <td data-label="Manager">${who}<span class="tr-badges">${managerFlags(r)}</span></td>
        <td data-label="Rate / point" class="num">${contract ? `<span title="₿${contract.rateManagement} per point per hour">${rateFmt(contract.rateManagement)}</span>`
          : vacancy?.rate != null ? `<span class="tr-muted" title="${offer ? 'The open offer\'s rate' : 'Suggested rate'}">${rateExact(vacancy.rate)}</span>` : dash}</td>
        <td data-label="Value / day" class="num">${money(row?.valueDay)}</td>
        <td data-label="Pay / day" class="num">${money(-row?.costDay, row?.costDay ? 'tr-neg' : '')}</td>
        <td data-label="Profit / day" class="num">${vacancy?.profitMin != null
          ? `<span class="${tone(vacancy.profitMin)}" title="If a manager with ${pts(vacancy.minPoints)} takes it">${perDay(vacancy.profitMin)}</span><small>at ${pts(vacancy.minPoints)}${vacancy.minPoints < 11 ? `; 11: ${perDay(vacancy.profitMax)}` : ''}</small>`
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
      <div class="tr-section-heading"><h3 class="tr-pane-title">Managers</h3>${help('How manager profit is calculated', `<p><strong>Value</strong> is the production a manager adds: each point gives every employee +2%, engines nothing. <strong>Pay</strong> is rate × points, every hour.</p><p><strong>Break-even</strong> is what a point earns here per hour. Below it, a manager of any level makes money. Above it, every point loses.</p>${profitPricingHelp}<p><strong>Game</strong> repeats the figure at the game's prices.</p><p>An <strong>inactive</strong> manager (offline 3 days) adds and costs nothing.</p><p><strong>Hiring:</strong> the first player who meets your offer gets the job. You don't pick. The game lists offers by rate, highest first. Post at the top offer's rate when that's under break-even. Otherwise post just under break-even and expect a slow fill. Ask for at least ${ManagerCore.SUGGESTED_MIN_POINTS} points. A third of recent hires had 1 point, and a manager earns you money per point.</p><p><strong>Cut pay</strong> asks a manager for the highest rate that still pays, which is just under break-even and no more than the top offer. They have to accept, and they may quit instead.</p><p><strong>Replace</strong> compares a market hire at the suggested rate and minimum with what the manager earns now. It can start once the 24 h lock ends. It assumes the slot sits empty about ${ManagerCore.GAP_HOURS.hire} h for an offer at the top and ${ManagerCore.GAP_HOURS.slow} h under it (the median age of open offers), and the gain must pay that back within ${ManagerCore.PAYBACK_DAYS} days.</p><p><strong>Fire</strong> only when a manager loses money and no allowed rate would pay.</p><p><strong>Move</strong> and <strong>Swap</strong> place your managers where their points are worth most, with the most points on the highest break-even. Each keeps their own pay. The game allows a move during the 24 h lock, but anyone moved can resign straight afterwards. Each manager moved must gain ₿${ManagerCore.CHURN.minGain}/day, and a move beats a replace or fire only when it gains more.</p><p>A change, or a vacancy, must gain at least ₿${ManagerCore.CHURN.minGain}/day after allowing for prices moving ${ManagerCore.CHURN.priceU * 100}%.</p>`)}</div>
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

  // Overview: the ordered assignment steps and the same priorities as Next actions.
  let drawPlan, planDisplay;
  const gainLabel = (value, digits = 2) => `${value < 0 ? '−' : '+'}₿${Math.abs(value).toFixed(digits)}`;
  const openTool = (tab, text, target = '') =>
    `<button type="button" class="tr-link" data-go-tab="${tab}" ${target}>${text} →</button>`;

  function facts(pairs) {
    return `<dl class="trq-facts">${pairs.map(([label, value]) =>
      `<div><dt>${label}</dt><dd>${escapeHtml(value ?? '—')}</dd></div>`).join('')}</dl>`;
  }

  const searchText = (...parts) => parts.join(' ').toLowerCase();
  const dayMoney = hourly => hourly == null ? '—' : gainLabel(hourly * 24);
  const employeeLink = e => `<button type="button" class="tr-link" data-profile="employees" data-id="${escapeHtml(e._id)}">${escapeHtml(e.name)}</button>`;

  function equippedLabel(emp) {
    if (emp.toolStatus?.isBroken) return 'Broken tool';
    if (!emp.toolItem) return 'No tool';
    if (!emp.toolStatus?.isUsable) return 'Tool unavailable';
    const bonus = emp.toolStatus.bonusPercent;
    if (planDisplay) return planDisplay.toolText({ id: 'equipped:' + emp._id, bonus }, emp._id);
    // Capacity left as the game shows it, a percentage.
    const left = emp.toolItem.state / (emp.toolItem.maxState || 100) * 100;
    return `Tool +${bonus}%${Number.isFinite(left) ? ` · ${Math.round(left * 10) / 10}% left` : ''}`;
  }

  function employeeProfile(emp, entry, profit, days) {
    const target = `data-go-emp="${escapeHtml(emp._id)}"`;
    const stat = k => emp.breakdown?.[k]?.total ?? emp.base?.[k];
    const dest = plannedMove(emp._id)?.to;
    const move = dest && team.companies.find(x => x.company._id === dest);
    const nextProduct = planDisplay?.switchTo.get(dest || entry.company._id);
    const next = currentPlan() && planDisplay?.assigned.has(emp._id) ? plannedTool(emp._id) : undefined;
    const toolChange = next !== undefined && next?.id !== (emp.toolItem ? 'equipped:' + emp._id : undefined);
    const history = (emp.trainingHistory || []).filter(h => h.pickedAt).sort((a, b) => b.pickedAt.localeCompare(a.pickedAt));
    const remaining = Math.max(0, (emp.potentialMax || 0) - (emp.potential || 0));
    const hand = pendingHand(emp);
    const keep = market && !taken.size && keepRows().find(r => r.emp._id === emp._id);
    return `<div class="trq-meta">${productIcon(entry.company.itemCode)} ${companyLink(entry.company)} ${disabledTag(entry.company)} <span>Age ${emp.age} · ${plural(days, 'working day')} left</span></div>
      ${facts([['Profit / day', dayMoney(profit)], ['Wage / hour', emp.wage == null ? null : '₿' + moneyFmt(emp.wage)],
        ['Happiness', emp.happinessBreakdown?.value], ['Production', stat('production')], ['Responsibility', stat('responsibility')], ['Luck', stat('luck')]])}
      <div class="trq-actions">${openTool('train', hand ? 'Compare waiting hand' : 'Training cards', target)}
        ${openTool('keep', 'Keep or replace', target)}</div>
      <h4>Assignment</h4>
      <p>${move ? `Move to ${companyLink(move.company)} · ` : ''}${escapeHtml(productName(move?.company.itemCode || entry.company.itemCode))}
        ${nextProduct ? ' → ' + escapeHtml(productName(nextProduct)) : ''}</p>
      <p>${equippedLabel(emp)}${toolChange ? ' → ' + (next ? planDisplay.toolText(next, emp._id) : 'Remove tool') : ''}</p>
      ${keep && !move && ['replace', 'fire'].includes(keepVerdict(keep)) ? `<p class="tr-warn">${escapeHtml(capitalised(keepWhy(keep)))}</p>` : ''}
      <h4>Traits</h4>${traitList(emp)}
      <details class="trq-history"><summary>Training history · ${remaining} of ${emp.potentialMax || 0} left</summary>
        ${history.length ? history.map(h => `<div><small>${escapeHtml(h.pickedAt.slice(0, 10))}</small> ${escapeHtml(pickText(h))}</div>`).join('') : '<p>No training recorded.</p>'}
      </details>`;
  }

  function employeeDirectory() {
    return team.companies.flatMap(entry => entry.employees.map(emp => {
      const company = entry.company, days = EC.workingDays(emp);
      const profit = empProfit(emp, entry, productFor(company.itemCode));
      const traits = (emp.traits || []).map(t => t.revealed === false ? 'hidden' : traitName(t.code) + argText(t));
      return {
        key: emp._id, title: emp.name, product: company.itemCode, days, profit,
        subtitle: companyName(company) + ' · ' + plural(days, 'day') + ' left',
        search: searchText(emp.name, companyName(company), productName(company.itemCode), ...traits),
        amount: dayMoney(profit), negative: profit < 0, kind: pendingHand(emp) ? 'Hand waiting' : 'per day',
        companies: [], detail: () => employeeProfile(emp, entry, profit, days),
      };
    }));
  }

  function companyProfit(entry) {
    const p = productFor(entry.company.itemCode), estimate = entry.estimate;
    return p && estimate ? (estimate.production || 0) * p.perPP - (estimate.wageCost || 0) - (estimate.managerCost || 0) : null;
  }

  function companyProfile(entry, profit, manager) {
    const { company: c, estimate: est } = entry;
    const id = c._id, product = c.itemCode, name = code => escapeHtml(productName(code));
    const plan = currentPlan();
    const row = plan?.products && market && EmployeeProducts.rows([{ id, product, disabled: !!c.disabledAt }], plan, market)[0];
    const target = row?.report?.to;
    const margin = v => v == null ? '—' : '₿' + v.toFixed(4);
    const managerName = entry.manager === undefined ? 'Unavailable' : entry.manager ? entry.managerUser?.username || 'Unknown' : 'Vacant';
    const vacancy = !entry.rosterMissing && !c.disabledAt && entry.employees.length < headcountCap(c);
    return `<div class="trq-meta" data-company-focus="${escapeHtml(id)}">${productIcon(product)} ${name(product)} · ${entry.employees.length} / ${headcountCap(c)} slots
        ${disabledTag(c)} · ${gameLink(c, 'Open in game ↗')}</div>
      ${facts([['Profit / day', dayMoney(profit)], ['Output / hour', est ? fmtNum(est.production || 0) : null],
        ['Payroll / day', est ? '₿' + moneyFmt(((est.wageCost || 0) + (est.managerCost || 0)) * 24) : null]])}
      <div class="trq-actions">${openTool('products', 'Compare products')}${openTool('managers', 'Managers')}
        ${vacancy ? openTool('hire', 'Compare candidates', `data-go-company="${escapeHtml(id)}"`) : ''}</div>
      <h4>Product</h4>
      ${target ? `<p>${name(product)} → ${productIcon(target)} <strong>${name(target)}</strong> · <b class="trq-gain">${perDay(row.report.gain.live)}</b></p>
        <small>${row.report.concrete} concrete${Number.isFinite(row.report.payback) ? ' · Payback in ' + fmtNum(row.report.payback) + ' days' : ''}</small>`
        : `<p>${row ? escapeHtml(EmployeeProducts.VERDICT[row.verdict][0]) : planRunning() ? 'Comparing products…' : 'No comparison available'} · ${name(product)}</p>`}
      ${row?.excluded ? `<p class="tr-warn">${escapeHtml(row.excluded.reason)}</p>` : ''}
      ${row?.alternatives.length ? `<details class="trq-history"><summary>Margin per PP · ${margin(row.now.live)} now</summary>
        ${row.alternatives.map(a => `<div>${productIcon(a.code)} ${name(a.code)} <b>${margin(a.live)}</b> ${a.spike ? 'Price spike' : ''}</div>`).join('')}</details>` : ''}
      <h4>Manager</h4><p>${escapeHtml(managerName)}${entry.manager ? ` · +${entry.manager.productionBonusPercent}%` : ''}
        ${manager?.row && entry.manager ? ' · ' + perDay(manager.row.profitDay) : ''}</p>
      ${manager && market ? entry.manager ? actionNote(manager) : vacancyNote(manager) : ''}
      ${entry.rosterMissing ? '<p class="tr-warn">Employee list unavailable.</p>' : ''}`;
  }

  function companyDirectory() {
    return team.companies.map(entry => {
      const { company: c, employees } = entry, profit = companyProfit(entry);
      return {
        key: c._id, title: companyName(c), product: c.itemCode, profit,
        subtitle: productName(c.itemCode) + ' · ' + employees.length + '/' + headcountCap(c) + ' slots',
        search: searchText(companyName(c), productName(c.itemCode), entry.managerUser?.username, ...employees.map(e => e.name)),
        amount: dayMoney(profit), negative: profit < 0, kind: c.disabledAt ? 'Disabled' : 'per day',
        companies: entry.rosterMissing ? [] : [c._id], detail: () => companyProfile(entry, profit, managerRows().find(r => r.entry === entry)),
      };
    });
  }

  function companyLineup(ids, after, profile, employeeId) {
    return ids.map(id => {
      const entry = team.companies.find(x => x.company._id === id);
      if (!entry) return '';
      const { company } = entry;
      const product = (after && planDisplay.switchTo.get(id)) || company.itemCode;
      const staff = after ? team.companies.flatMap(x => x.employees.filter(e =>
        (plannedMove(e._id)?.to || x.company._id) === id)) : entry.employees;
      const list = staff.map(e => {
        const next = after && planDisplay.assigned.has(e._id) ? plannedTool(e._id) : undefined;
        const label = next === undefined ? equippedLabel(e) : next ? planDisplay.toolText(next, e._id) : 'No tool';
        const source = after && plannedMove(e._id) && team.companies.find(x => x.employees.includes(e));
        return `<li${e._id === employeeId ? ' class="trq-subject"' : ''}>
          <span>${employeeLink(e)} · ${e.age}${source ? ` <small>← ${companyLink(source.company)}</small>` : ''}</span>
          <span>${label}</span></li>`;
      }).join('');
      return `<h4>${productIcon(product)} ${profile ? '' : companyLink(company)} <small>${escapeHtml(productName(product))}</small> ${disabledTag(company)}
        <small>${staff.length} / ${headcountCap(company)} slots</small></h4>
        <ul>${list || '<li>Empty</li>'}</ul>`;
    }).join('');
  }

  // Use the very same quotes and career runs that opening Training cards
  // would pick up, without changing the employee selected on that tab.
  function handPreview(emp, hand) {
    if (hand.missing) return '<p class="tr-warn">Some cards could not be read. Reload the hand before choosing.</p>';
    if (!market.ppValue) return pricesNote();
    const preview = handPreviews.get(emp._id);
    if (planRunning() || !preview || preview.batch.status === 'pending') return '<p>Valuing the hand…</p>';
    const { batch, revision } = preview;
    const model = modelOf(emp);
    const rows = withQuotes(handRows(emp, hand, { model }), batch);
    const career = careerOf(revision);
    const pending = career?.running || autoCareerPending(revision);
    const pick = EmployeeSummary.handPick(rows, () => career?.stats ? career : null);
    const best = !pending && pick.best;
    const move = best && EmployeeSummary.contractMove(best, emp._id, team, pick.figures.get(best));
    const figure = x => pick.figures?.get(x);
    return `<div class="trq-hand">${rows.map(x => `<div class="${x === best ? 'trq-best' : ''}">
        <small>${x === best ? '✓ Pick' : pick.closes?.includes(x) && !pending ? 'Close' : 'Card ' + (x.slot + 1)}</small>
        <strong>${escapeHtml(cardTitle(x.c))}</strong>
        <span>${escapeHtml(effectText(x.c, model.employee))}</span>
        <b>${!figure(x) ? 'Not valued' : perDayText(figure(x).value, rows.days)}</b></div>`).join('')}</div>
      <p>${pending ? 'Comparing careers…' : `Average over ${plural(rows.days, 'working day')} left.`}
        ${batch.status === 'fallback' && (pending || EmployeeSummary.stayingFigures(pick).length) ? 'Current company only.' : ''}
        ${move ? `Move to ${companyLink(move)} before taking Long contract.` : ''}
        ${pick.gamble ? 'The recommended card is a gamble.' : ''}</p>`;
  }

  function replacementComparison(r) {
    const { run, days, stay, gain, fresh, left } = r;
    const pp = market?.ppValue;
    if (!(pp > 0 && days > 0 && run.days > 0) || !Number.isFinite(run.hands)) return '';
    const current = stay / days, hire = run.gross / run.days;
    const scale = Math.max(current, hire, 0);
    const energy = Math.round(run.hands) * 10;
    const rerolls = Math.round(run.hands) - 1;
    const vacancy = Math.max(0, fresh.rate) * run.empty;
    // Add the displayed costs back in cents so the breakdown sums to the quoted gain.
    const cents = n => Math.round(n * pp * 100);
    const extra = (cents(gain) + cents(run.energy) + cents(vacancy)) / 100;
    const money = n => gainLabel(n * pp);
    const rank = chance => ((1 - chance) * 100).toFixed(2) + '%';
    const bar = (label, daily, note) => `<div>
      <div class="trq-cost"><b>${label}</b><b>${money(daily).replace(/^\+/, '')}/day</b></div>
      <div class="trq-track"><i style="width:${scale ? Math.max(0, daily) / scale * 100 : 0}%"></i></div>
      <small>${note}</small></div>`;
    const reason = stay < 0 ? r.emp.name + ' ' + fireWhy(r) + '.'
      : stay > 0 && !left ? r.emp.name + ' earns a profit but has no training left.'
      : 'The expected hire is worth more over the full career.';
    const wait = run.empty < 0.05 ? 'under 0.1 day' : run.empty.toFixed(1) === '0.5' ? '~½ day' : `~${plural(+run.empty.toFixed(1), 'day')}`;
    return `<p>${escapeHtml(reason)} Finding a replacement could take about ${energy} energy.</p>
      <div class="trq-earnings">
        ${bar(escapeHtml(r.emp.name), current, `${plural(days, 'working day')} left · ${left ? plural(left, 'training') + ' left · ' : ''}Includes coworker effects`)}
        ${bar('Expected hire', hire, `About ${plural(Math.round(run.days), 'working day')} · Before recruitment costs`)}
      </div>
      <div class="trq-cost"><span>Extra earnings over comparable time</span><span>${gainLabel(extra)}</span></div>
      <div class="trq-cost"><span>Recruit${rerolls > 0 ? ' + ~' + plural(rerolls, 'reroll') : ''} <small>· ${energy} energy</small></span><span>${money(-run.energy)}</span></div>
      ${run.empty > 0 ? `<div class="trq-cost"><span>Empty slot <small>· ${wait}</small></span><span>${money(-vacancy)}</span></div>` : ''}
      <div class="trq-cost trq-net"><b>Estimated net gain</b><b class="trq-gain">${money(gain)}</b></div>
      <details><summary>${r.chance < 0.1 ? 'Why replace someone ranked so highly?' : 'How is the gain calculated?'}</summary>
        <p>${escapeHtml(r.emp.name)} beats the best candidate in ${rank(r.chance)} of fresh hands. The hiring threshold is ${rank(r.cleared)}. Even a small gap in rank can hide a large difference in earnings.</p>
        <p>The estimate assumes you reroll until a candidate clears the threshold. It accounts for what the slot could earn after retirement and what the energy could earn elsewhere. The search may take longer.</p>
      </details>`;
  }

  function priorityRow(r) {
    const { entry, emp, kind, value, keep } = r;
    const c = entry.company, hand = kind === 'hand', train = kind === 'train', hire = kind === 'hire';
    const firing = kind === 'fire', vacant = hire && !(r.net > 0);
    const name = companyName(c);
    const title = vacant ? 'Leave vacant in ' + name : hire ? 'Recruit in ' + name : hand || train ? emp.name : (firing ? 'Fire ' : 'Replace ') + emp.name;
    const days = train ? EC.workingDays(emp) : 0;
    const lifetime = train && days > 0 && market.ppValue > 0 && Number.isFinite(value) ? value * market.ppValue : null;
    const gain = lifetime ?? (kind === 'replace' && market.ppValue ? keep.gain * market.ppValue : null);
    const amount = vacant ? `≈ ${signedPP(r.net)} PP` : hand ? RARITY_NAME[r.hand.rarity] : firing ? 'Leave vacant'
      : gain != null ? gainLabel(gain) : `≈ ${signedPP(value)} PP`;
    const detail = () => {
      const target = hire ? `data-go-company="${escapeHtml(c._id)}"` : `data-go-emp="${escapeHtml(emp._id)}"`;
      const traits = hand || train ? (emp.traits || []).map(t =>
        `<span class="tr-asg-tag">${t.revealed === false ? 'Hidden trait' : escapeHtml(traitName(t.code) + argText(t))}</span>`).join('') : '';
      let body;
      if (hand) {
        body = `<p>${amount} hand waiting</p><div class="tr-asg-tags">${traits}</div>${handPreview(emp, r.hand)}${openTool('train', 'Full comparison and record pick', target)}`;
      } else if (train) {
        body = `<p>${plural(r.left, 'training')} left · Age ${emp.age} · 10 energy</p>
          ${traits ? `<div class="tr-asg-tags">${traits}</div>` : ''}
          ${lifetime == null ? amount : facts([['Daily gain', gainLabel(lifetime / days, 3)],
            ['Hourly gain', gainLabel(lifetime / days / 24, 3)], ['Days left', days]])}
          <p>No cards dealt yet. These estimates are for the next draw${r.pricing === 'fallback' ? ' in the current company only' : ''}.</p>
          ${openTool('train', 'View training cards', target)}`;
      } else if (hire) {
        const advice = vacant ? 'Leave the slot open. A typical hire here would not cover the energy cost.'
          : `${escapeHtml(runText(r.run))} to clear the hiring bar. ${amount} per 10 energy before moves.`;
        body = `<p>${entry.employees.length} of ${r.cap} slots used${r.run.scout != null ? ' · Recruiter scout' : ''}</p>
          <p>${advice}</p>${openTool('hire', 'Compare candidates', target)}`;
      } else {
        const room = entry.employees.length < headcountCap(c);
        const comparison = !firing && replacementComparison(keep);
        body = `<p>Age ${emp.age}${keep.from ? ` · Can be fired from ${utcTime(keep.from)}` : ''}</p>
          ${comparison || '<p>' + escapeHtml(capitalised(keepWhy(keep))) + '</p>'}
          ${firing ? '<p>Leave the slot empty. A new hire here would lose money.</p>'
            : room ? '' : '<p>Check the planned moves before firing. Reload employees after firing to compare candidates.</p>'}
          ${openTool('keep', 'Keep or replace', target)}
          ${room && !firing ? openTool('hire', 'Compare candidates', `data-go-company="${escapeHtml(c._id)}"`) : ''}`;
      }
      return `<div class="trq-priority">${emp ? employeeLink(emp) + ' · ' : ''}${companyLinkHtml(c)}${body}</div>`;
    };
    return {
      key: JSON.stringify([kind, vacant, c._id, emp?._id, emp?.lastTrainedAt, r.hand?.drawnAt, r.left, entry.employees.length]),
      product: c.itemCode, companies: [c._id], title, subtitle: hire ? plural(r.cap - entry.employees.length, 'open slot') : name,
      negative: vacant || lifetime < 0, kind: vacant ? 'net gain' : hand ? 'Hand waiting' : firing ? 'Fire' : amount.includes('PP') ? 'per 10 energy' : 'career gain',
      heading: train ? 'Train ' + emp.name : undefined,
      amount, detail, employeeId: emp?._id, careerGain: lifetime != null ? gainLabel(lifetime, 3) : gain != null ? amount : null,
    };
  }

  function renderPlan({ all, profit, priced, energy, bar, breakdown }) {
    const result = currentPlan(), display = result && planDisplay;
    const blocked = taken.size > 0;
    const steps = !blocked && display ? display.cards.map(card => ({
      ...card, amount: gainLabel(card.value), negative: card.value < 0,
      context: `${card.kind} · ${plural(result.days, 'day')}`, careerGain: gainLabel(card.value),
      daily: gainLabel(card.value / result.days) + '/day',
    })) : [];
    const train = [], hire = [];
    if (!blocked && market) {
      for (const { emp, entry } of actionEmployees()) {
        const hand = pendingHand(emp);
        if (hand) train.push(priorityRow({ kind: 'hand', emp, entry, hand }));
      }
      const { ready, fire, losing } = energyActions();
      for (const keep of fire) hire.push(priorityRow({ ...keep, keep, kind: 'fire' }));
      for (const row of ready) (row.kind === 'train' ? train : hire).push(priorityRow(row));
      for (const row of losing) hire.push(priorityRow(row));
    }
    const metric = (label, text, cls = '') => `<div><small>${label}</small><strong class="${cls}">${text}</strong></div>`;
    const stats = `<div class="trq-stats">
      ${metric('Plan gain' + (display ? ' · ' + plural(result.days, 'day') : ''), display ? gainLabel(result.gain) : '…', 'trq-gain')}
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
    const notice = `${pending ? actionsStatus(pending) : ''}
      ${warnings.length ? `<p class="tr-warn">${escapeHtml(warnings.join(' · '))} · ${settings}</p>` : ''}`;
    const pause = blocked ? 'A training choice is awaiting confirmation. <button type="button" class="tr-link" data-reload>Reload employees</button>' : '';
    drawPlan({
      player: team.username, groups: [steps, train, hire, staff, companies], metrics, planned: !!display, pending, stats, notice, breakdown,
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
      : !total.projectedSelfWork ? 'self-work estimate unavailable'
      : `${perDay(total.total - total.self + total.projectedSelfWork.profit)} with ${total.projectedSelfWork.energy} energy spent on self-work in ${escapeHtml(total.projectedSelfWork.company.name || productName(total.projectedSelfWork.company.itemCode))}`;
    const missing = team.companies.filter(x => x.rosterMissing);
    const breakdown = `
      ${missing.length ? `<p class="tr-warn">Employee lists failed to load for ${missing.map(x => escapeHtml(companyName(x.company))).join(', ')}. Recommendations omit these companies. <button type="button" class="tr-link" data-reload>Retry</button>.</p>` : ''}
      <div class="tr-section-heading"><h3 class="tr-pane-title">Summary</h3>${help('How summary totals are calculated', `${profitPricingHelp}<p><strong>Employee profit</strong> uses current employee estimates at today's prices, after wages and manager pay. It excludes engines and self-work.</p><p><strong>Total profit</strong> combines current engine output with employee output from the last full UTC day. It uses today's prices and subtracts wages and manager pay. It excludes self-work.</p><p>The estimate below Total profit adds self-work using one full energy bar and your Production stat. It uses today's prices at your company with the highest margin per production point. It assumes space in production storage and does not include energy regenerated while working.</p>`)}</div>
      <div class="tr-tiles">
        ${tile('Employees', all.length, `${team.companies.length} companies`)}
        ${tile('Production', `${(prod * 24).toFixed(2)} PP/day`, 'from employees')}
        ${tile('Wages', perDay(-wage * 24), 'employees', '', 'tr-neg')}
        ${tile('Manager pay', perDay(-mgr * 24), '', '', mgr ? 'tr-neg' : '')}
        ${tile('Employee profit', market ? perDay(profit * 24) : '…', priced ? 'after wages and manager pay' : 'some products unpriced', '', market ? tone(profit) : '')}
        ${tile('Total profit', totalAvailable ? perDay(total.total - total.self) : 'Unavailable', totalNote, '', totalAvailable ? tone(total.total - total.self) : '')}
        ${tile('Toolboxes', `${(boxes * 24).toFixed(2)}/day`)}
        ${energy == null ? '' : tile('Energy', `${energy}${bar?.max ? ` / ${bar.max}` : ''}`, escapeHtml(energyFullText()), 'tr-energy')}
      </div>
      `;
    if (drawPlan) renderPlan({ all, profit, priced, energy, bar, breakdown });
    renderEmployees();
    if (market) for (const fn of watchers) fn(snapshot());
  }

  // One load at a time: a call during a load gets that load's promise.
  let loading = Promise.resolve();
  let loadError = null;
  function runLoad(username) {
    if (!busy) loading = loadAccount(username);
    return loading;
  }

  async function loadAccount(username) {
    username = (username || '').trim();
    if (!username || busy) return;
    busy = true;
    $load.disabled = true;
    setStatus('');
    steps.reset();
    loadError = null;
    try {
      const [loaded] = await Promise.all([loadTeam(username), refreshMarket()]);
      steps.setStep(5, 'active', { sub: 'Finishing prices and preparing recommendations' });
      await marketLoad;
      if (!view.restore && team?.username !== loaded.username) {
        view.mode = 'planner';
        view.item = null;
        view.restore = true;
      }
      team = loaded;
      loadId++;
      rescan = false;
      for (const t of taken.values()) clearTimeout(t.timer);
      taken.clear();
      confirmed = null;
      lastSync = Date.now();
      // The plan first: card values wait for the tools it hands out, so
      // asking for them before it starts would price them twice.
      assignments?.refresh();
      assignments?.run({ auto: true });
      // Refresh the selected employee from the game (trainings, traits and
      // wage change between visits), or select the next one to train.
      const want = [view.emp, input.pick].find(id => findEmployee(id));
      view.emp = null;
      useEmployee(want || defaultPick());
      // A hire since the last load clears the hand they came from, so its
      // typed cards go: their company's, or, once they have moved on, the
      // hand typed last. The day's rerolls stay counted: their energy is spent.
      if (recruit.seen) {
        const was = new Set(recruit.seen);
        for (const x of team.companies) for (const emp of x.employees) {
          if (was.has(emp._id)) continue;
          const moved = Date.parse(emp.lastMovedAt) > Date.parse(emp.createdAt) + 6e4;
          delete recruit.hands[moved ? recruit.company : x.company._id];
        }
      }
      recruit.seen = team.companies.flatMap(x => x.employees.map(emp => emp._id));
      saveRecruit();
      setStatus('');
      $username.value = team.username;
      RecentPlayers.remember(team.username);
      renderTeam();
      renderRecruitForm();
      renderFire();
      $hint.classList.add('hidden');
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
      $load.disabled = false;
    }
  }

  // The best employee to train next, or the first one.
  const defaultPick = () => feedRows().find(r => r.kind === 'train' && r.ready)?.emp._id || allEmployees()[0]?._id || '';

  function useEmployee(id) {
    const found = findEmployee(id);
    if (!found) return;
    input = { ...inputsFor(found.emp, found.entry), pick: id, hand: pendingHand(found.emp) };
    renderResult(); renderFire(); renderTeam();
  }

  // --- The employee tabs: side roster, header, I took this ---
  // Desktop: every employee down the side, by company, to switch between
  // them while staying on the tab. Phones use the picker instead.
  function renderSide() {
    const verdicts = new Map(keepRows().map(r => [r.emp._id, keepVerdict(r)]));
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
    const profit = empProfit(emp, entry, p);
    const left = Math.max(0, (emp.potentialMax || 0) - (emp.potential || 0));
    const stat = k => {
      const base = statShown(k, emp.base?.[k] ?? 0), total = statShown(k, emp.breakdown?.[k]?.total ?? emp.base?.[k] ?? 0), diff = total - base;
      return `${STAT_SHORT[k]} <b>${base}</b>${diff ? `<span class="${diff < 0 ? 'tr-neg' : 'tr-pos'}">${diff > 0 ? '+' : '−'}${Math.abs(diff)}</span>` : ''}`;
    };
    const hb = emp.happinessBreakdown;
    const hand = pendingHand(emp);
    const status = hand ? `<p class="tr-emp-status"><span class="tr-badge tr-badge-hand">Hand</span> ${RARITY_NAME[hand.rarity]} hand waiting${hand.drawnAt ? `, dealt ${utcTime(new Date(hand.drawnAt))}` : ''}.${view.tab === 'train' ? '' : ` <button type="button" class="tr-link" data-go-tab="train" data-go-emp="${emp._id}">Rank it</button>`}</p>`
        : doneToday(emp) ? `<p class="tr-emp-status">Trained today. Next training at 00:00 UTC, in ${escapeHtml(formatDuration(untilReset()))}.</p>` : '';
    $empHead.innerHTML = `<div class="tr-emp-name"><strong>${employeeLink(emp)}</strong> <span class="tr-muted">${companyLinkHtml(entry.company)}${p ? ` (${p.ratio.toFixed(2)}×)` : ''}</span>${disabledTag(entry.company)}</div>
      <div class="tr-emp-facts"><span>Age <b>${emp.age}</b> · ${plural(EC.workingDays(emp), 'working day')}</span>
        <span>${stat('production')} · ${stat('responsibility')} · ${stat('luck')}</span>
        <span><b>${left}</b> of ${emp.potentialMax || 0} trainings left</span>
        ${hb && typeof hb.value === 'number' ? `<span class="${hb.value < 30 ? 'tr-warn' : ''}">Happiness <b>${fmtNum(hb.value)}</b></span>` : ''}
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
    // The last pick the game had recorded, to tell this one from it.
    const lastPick = (emp.trainingHistory || []).reduce((a, h) => h.pickedAt > a ? h.pickedAt : a, '');
    invalidateTraining(found.entry.company._id, team.userId);
    taken.set(emp._id, { text: c.card === 'wildCard' ? 'Wild card' : `${cardTitle(c)}: ${effectText(c)}`, rolled: [], lastPick, card: c.card, pending: JSON.stringify(emp.pendingTraining) });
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
    confirmTaken(emp._id);
  }

  // A recorded choice confirmed from the game: the company's roster is read
  // again until history holds a newer pick, or a Reroll replaces the hand.
  // The history is what counts, not whether a hand is still waiting: once a
  // pick lands the employee can be trained again at once, so a new hand may
  // already be there. The fresh roster replaces the company's (a card can
  // change coworkers too) and advice resumes once no choice is left unconfirmed.
  const CONFIRM_TRIES = 12, CONFIRM_EVERY_MS = 15000;
  let confirmed = null;   // { emp, text }: the last pick the game confirmed
  async function confirmTaken(empId, tries = CONFIRM_TRIES) {
    const t = taken.get(empId), found = findEmployee(empId);
    if (!t || !found || t.checking) return;
    clearTimeout(t.timer);
    t.checking = true; t.gaveUp = false;
    let pick = null, roster = null, estimate, rosters = null;
    const { entry } = found, load = loadId;
    try {
      [roster, estimate] = await Promise.all([
        trpc('employee.getCompanyEmployees', { companyId: entry.company._id }, { retry: true, fresh: true }),
        trpc('employee.getCompanyEstimate', { companyId: entry.company._id }, { fresh: true }).catch(() => entry.estimate),
      ]);
      const fresh = Array.isArray(roster) ? roster.find(x => x._id === empId) : null;
      // A Reroll the history doesn't list shows as a different hand.
      const rerolled = t.card === 'reroll' && fresh?.pendingTraining?.offers?.length && JSON.stringify(fresh.pendingTraining) !== t.pending;
      pick = (fresh && newestPick(fresh, t.lastPick ?? '')) || (rerolled ? { card: 'reroll' } : null);
      if (pick) rosters = await rostersAfter(entry, roster, estimate);
    } catch (err) { console.warn('[training] pick check failed', err); }
    t.checking = false;
    if (load !== loadId || taken.get(empId) !== t || !findEmployee(empId)) return;   // reloaded meanwhile
    // The pick is in, but the other companies' rosters didn't settle: it
    // counts once they do, so the team it leaves lists everyone once.
    if (pick && !rosters) { rescan = true; pick = null; }
    if (!pick) {
      if (tries > 1) t.timer = setTimeout(() => confirmTaken(empId, tries - 1), CONFIRM_EVERY_MS);
      else t.gaveUp = true;
      if (input.pick === empId) renderResult();
      return;
    }
    if (rosters.size === team.companies.length) rescan = leftEvery(rosters);
    applyRosters(rosters);
    taken.delete(empId);
    confirmed = { emp: empId, text: pickText(pick) };
    if (taken.size) { renderAfter(['picker', 'team']); return; }
    refreshAdvice();
  }

  // Fresh rosters and estimates in place of the loaded ones: `fresh` maps a
  // loaded company to { roster, estimate }. Anyone a fresh roster lists has
  // left every company that wasn't read again, so nobody is listed twice.
  function applyRosters(fresh) {
    const read = [...fresh].filter(([, f]) => Array.isArray(f.roster));
    const listed = new Set(read.flatMap(([, f]) => f.roster.filter(e => !e.leftAt).map(e => e._id)));
    const now = new Map(read.map(([x, f]) => [x.company._id, f]));
    team = { ...team, companies: team.companies.map(x => {
      const f = now.get(x.company._id);
      if (!f) return { ...x, employees: x.employees.filter(e => !listed.has(e._id)) };
      return { ...x, estimate: f.estimate ?? x.estimate ?? null, rosterMissing: false,
        employees: f.roster.filter(e => !e.leftAt).map(e => ({ ...e, traits: EC.currentTraits(e.traits) })) };
    }) };
  }
  // Whether someone joined `entry` or left it: a hire, a departure, or a
  // move or swap made in the game, which changes another company too.
  function joinedOrLeft(entry, roster) {
    const was = new Set(entry.employees.map(e => e._id)), live = roster.filter(e => !e.leftAt);
    return live.length !== was.size || live.some(e => !was.has(e._id));
  }
  // Every company is read again on the next sync while this is set: a read
  // of them all didn't settle, so the team may not show a move or swap yet,
  // and the selected company's roster alone can't tell any more.
  let rescan = false;
  // Bumped when an account loads: a read started before it is dropped.
  let loadId = 0;
  // The rosters to take in after `entry`'s was read again: its own, or every
  // company's when someone joined or left it (or `rescan` is set), since
  // whoever left may be in any other now (one batched request for the
  // rosters, one for the estimates). Null when they don't settle: a roster
  // that didn't load, or an employee two rosters both list (read either side
  // of a move). Keep the team as it is then, which lists everyone once.
  async function rostersAfter(entry, roster, estimate) {
    if (!Array.isArray(roster)) return null;
    if (!rescan && !joinedOrLeft(entry, roster)) return new Map([[entry, { roster, estimate }]]);
    const companies = team.companies, load = loadId;
    if (!companies.includes(entry)) return null;
    const by = companies.map(x => ({ companyId: x.company._id }));
    const none = err => { console.warn('[training] company rosters failed', err); return by.map(() => null); };
    const [rosters, estimates] = await Promise.all([
      trpcManyValues('employee.getCompanyEmployees', by, { fresh: true }).catch(none),
      trpcManyValues('employee.getCompanyEstimate', by, { fresh: true }).catch(none),
    ]);
    if (load !== loadId || team.companies !== companies) return null;
    const read = companies.map((x, i) => x === entry && !Array.isArray(rosters?.[i]) ? { roster, estimate }
      : { roster: rosters?.[i], estimate: estimates?.[i] ?? null });
    const seen = new Set();
    const settled = read.every(f => Array.isArray(f.roster)
      && f.roster.filter(e => !e.leftAt).every(e => !seen.has(e._id) && seen.add(e._id)));
    return settled ? new Map(companies.map((x, i) => [x, read[i]])) : null;
  }
  // Whether someone the team lists is on none of the `fresh` rosters of every
  // company: a departure, or a move whose two sides were read either side of
  // it. One more read of them all, on the next sync, tells which.
  function leftEvery(fresh) {
    const listed = new Set([...fresh.values()].flatMap(f => f.roster.filter(e => !e.leftAt).map(e => e._id)));
    return team.companies.some(x => x.employees.some(e => !listed.has(e._id)));
  }
  // Every part redrawn from the current team, the plan first.
  function refreshAdvice() {
    assignments?.refresh();
    assignments?.run({ auto: true });
    useEmployee(findEmployee(input.pick) ? input.pick : defaultPick());
    renderTeam();
    renderRecruitForm();
    renderFire();
    showTab(view.tab);
  }

  // --- Live sync: picks made in the game show without a reload ---
  // The selected employee's company is read again when this page comes back
  // into view or focus (pick in the game, switch back), when another
  // employee is selected, and every minute while it stays in view. Each read
  // is one roster and one estimate request; none while the page is hidden.
  // When someone joined or left that company, every company is read again,
  // and again on the next sync while a read of them all hasn't settled
  // (until then the page keeps the team it had, which lists everyone once).
  // Only a new hand, a pick, or a hire or departure redraws the page: wages
  // and happiness drift between reads and would replan for nothing.
  const SYNC_EVERY_MS = 60000, SYNC_GAP_MS = 4000;
  let lastSync = 0, syncing = false;
  const lastPickAt = emp => (emp.trainingHistory || []).reduce((a, h) => h.pickedAt > a ? h.pickedAt : a, '');
  // Reroll picks aren't written to trainingHistory, so a changed hand counts too.
  const handState = emp => JSON.stringify([emp.pendingTraining ?? null, lastPickAt(emp), emp.potential, emp.potentialMax]);
  const pageShown = () => !document.hidden && !!$shell.offsetParent;

  async function syncSelected() {
    if (!team || busy || syncing || !pageShown() || Date.now() - lastSync < SYNC_GAP_MS) return;
    const found = findEmployee(input.pick);
    if (!found) return;
    lastSync = Date.now();
    // A card marked with I took this has its own check, which pauses advice.
    if (taken.has(found.emp._id)) { confirmTaken(found.emp._id); return; }
    if (taken.size) return;
    const { emp: old, entry } = found, load = loadId;
    let roster, estimate, rosters;
    syncing = true;
    try {
      [roster, estimate] = await Promise.all([
        trpc('employee.getCompanyEmployees', { companyId: entry.company._id }, { fresh: true }),
        trpc('employee.getCompanyEstimate', { companyId: entry.company._id }, { fresh: true }).catch(() => entry.estimate),
      ]);
      rosters = await rostersAfter(entry, roster, estimate);
    } catch (err) { console.warn('[training] sync failed', err); return; }
    finally { syncing = false; }
    if (load !== loadId || !Array.isArray(roster) || busy || taken.size || !team.companies.includes(entry)) return;   // reloaded meanwhile
    // Every company's rosters didn't settle: keep the team, read them all next time.
    if (!rosters) { rescan = true; return; }
    if (rosters.size === team.companies.length) rescan = leftEvery(rosters);
    // Only a new hand, a pick, or someone joining or leaving redraws.
    const same = (x, list) => {
      const before = new Map(x.employees.map(e => [e._id, handState(e)])), live = list.filter(e => !e.leftAt);
      return live.length === before.size && live.every(e => before.get(e._id) === handState(e));
    };
    if ([...rosters].every(([x, f]) => same(x, f.roster))) return;
    const fresh = rosters.get(entry).roster.find(e => !e.leftAt && e._id === old._id);
    const pick = fresh && newestPick(fresh, lastPickAt(old));
    if (pick) confirmed = { emp: old._id, text: pickText(pick) };
    else if (fresh?.pendingTraining?.offers?.length && JSON.stringify(fresh.pendingTraining) !== JSON.stringify(old.pendingTraining ?? null)) {
      confirmed = { emp: old._id, text: old.pendingTraining?.offers?.length ? 'a new hand (Reroll)' : 'a new hand' };
    } else if (confirmed?.emp === old._id) confirmed = null;
    applyRosters(rosters);
    refreshAdvice();
  }
  // The newest training history entry after `after`, or null.
  function newestPick(emp, after) {
    return (emp.trainingHistory || []).filter(h => h.pickedAt > after)
      .sort((a, b) => b.pickedAt.localeCompare(a.pickedAt))[0] || null;
  }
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

  // Existing tab links open the corresponding detail over its parent view.
  function writeState() {
    if (!team || location.hash.replace(/^#/, '').split('?')[0] !== 'training') return;
    const params = new URLSearchParams({ u: team.username });
    if (view.mode !== 'planner') params.set('view', view.mode);
    if (view.item) params.set('item', view.item);
    if (view.tab !== 'overview') params.set('tab', view.tab);
    if (input.pick) params.set('emp', input.pick);
    writeHash('training', params);
  }

  function showTab(tab, { reveal = false } = {}) {
    const panel = Object.hasOwn(panels, tab) && location.hash.split('?')[0] === '#training';
    view.tab = panel ? tab : 'overview';
    if (view.restore && team && location.hash.split('?')[0] === '#training') {
      view.restore = false;
      drawPlan.go(view.mode, view.item);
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
    rankPricing();
    if (stalePanes.has(view.tab)) ({ employees: renderEmployees, keep: renderFire, products: renderProducts, managers: renderManagers })[view.tab]();
    renderPicker();
    if (view.mode === 'companies' && ['products', 'managers'].includes(tab)) {
      const companyId = view.item || $shell.querySelector('.trq-detail [data-company-focus]')?.dataset.companyFocus;
      const row = companyId && $inspector.querySelector(`[data-pane="${pane}"] tr [data-id="${CSS.escape(companyId)}"]`)?.closest('tr');
      if (row) {
        row.classList.add('trq-highlight');
        row.scrollIntoView({ block: 'center' });
      }
    }
    writeState();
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
    if (id !== input.pick) { useEmployee(id); syncSelected(); }
    showTab(tab, { reveal: true });
  }
  // From the side list: scroll the page to the top of the work area, where
  // the sticky list sits whole on screen. The list scrolls back by the same
  // amount where it can, so the clicked entry stays under the pointer, then
  // just enough to show the entry in full.
  function selectFromSide(id) {
    if (!findEmployee(id)) return;
    const was = $side.querySelector(`[data-side-emp="${CSS.escape(id)}"]`)?.getBoundingClientRect().top;
    if (id !== input.pick) { useEmployee(id); syncSelected(); }
    showTab(view.tab);
    $inspector.scrollTop = 0;
    const $on = $side.querySelector(`[data-side-emp="${CSS.escape(id)}"]`);
    if (!$on) return;
    if (was !== undefined) $side.scrollTop += $on.getBoundingClientRect().top - was;
    const box = $side.getBoundingClientRect(), r = $on.getBoundingClientRect();
    const visTop = Math.max(box.top, 0), visBottom = Math.min(box.bottom, window.innerHeight);
    if (r.top < visTop) $side.scrollTop -= visTop - r.top + 8;
    else if (r.bottom > visBottom) $side.scrollTop += r.bottom - visBottom + 8;
  }

  // --- Wiring ---
  // --- Dashboard summary ---
  // Loads the account through this page, so opening it afterwards shows
  // it at once, then resolves to its snapshot().
  async function summary(username, refresh = false) {
    if (!mounted) mount();
    const want = (username || '').trim().toLowerCase();
    if (refresh) await runLoad(username);
    // A load already running may be for another account; one more runs ours.
    for (let i = 0; i < 2 && team?.username?.toLowerCase() !== want; i++) await runLoad(username);
    if (team?.username?.toLowerCase() !== want) throw loadError || new Error(`Couldn't load employees for ${username}`);
    await marketLoad;
    return snapshot();
  }

  function mount() {
    drawPlan = EmployeePlanView.mount(document.getElementById('tr-plan-view'), {
      esc: escapeHtml, productIcon, lineup: companyLineup,
      navigate(mode, item) {
        view.mode = mode;
        view.item = item;
        writeState();
      },
    });
    assignments = EmployeeAssignments.mount(document.getElementById('tr-assignments-body'), {
      getTeam: () => taken.size ? null : team, getMarket: () => market, productName, productIcon,
      companyName: id => { const x = team?.companies.find(c => c.company._id === id); return x ? companyName(x.company) : null; },
      employeeLink: e => employeeLink({ _id: e.id, name: e.name }),
      companyLink: id => { const x = team?.companies.find(c => c.company._id === id); return x ? companyLink(x.company) : null; },
      onResult: (result, display) => {
        planDisplay = display;
        plan = result;
        if (result && !result.running) lastPlan = { plan: result, team, market };
        prefetchHands();
        renderResult();
        renderTeam();
        renderFire();
        renderProducts();
      },
      onSettings: () => { renderResult(); renderTeam(); },
    });
    $load.addEventListener('click', () => runLoad($username.value));
    $username.addEventListener('keydown', ev => { if (ev.key === 'Enter') runLoad($username.value); });
    RecentPlayers.mount($recent, u => { if (!busy) { $username.value = u; runLoad(u); } });
    window.addEventListener('hashchange', () => {
      if ($inspector.open && location.hash.split('?')[0] !== '#training') $inspector.close();
    });
    $inspector.addEventListener('close', () => {
      if (!$inspector.open && view.tab !== 'overview') showTab('overview');
    });
    $shell.addEventListener('pointermove', careerHover);
    window.addEventListener('resize', careerResize);
    $shell.addEventListener('pointerleave', careerHover);
    $shell.addEventListener('click', ev => {
      const profile = ev.target.closest('[data-profile]');
      if (profile) {
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
        ev.preventDefault();
        const { tab } = view;
        const top = $inspector.scrollTop;
        const origin = $inspector.open ? {
          label: panels[tab][1],
          resume() { showTab(tab); $inspector.scrollTop = top; },
        } : {};
        if ($inspector.open) showTab('overview');
        drawPlan.go(profile.dataset.profile, profile.dataset.id, origin);
        return;
      }
      if (ev.target.closest('[data-dismiss]')) { showTab('overview'); return; }
      const b = ev.target.closest('button'); if (!b) return;
      if (b.dataset.empSort) {
        const key = b.dataset.empSort;
        empView.flip = empView.sort === key && !empView.flip; empView.sort = key;
        saveEmpView(); renderEmployees();
        document.querySelector(`[data-emp-sort="${key}"]`)?.focus();
        return;
      }
      if (b.dataset.goTab) {
        if (b.dataset.goCompany) { recruit.company = b.dataset.goCompany; saveRecruit(); renderRecruitForm(); }
        if (b.dataset.goEmp) selectEmployee(b.dataset.goEmp, b.dataset.goTab);
        else showTab(b.dataset.goTab, { reveal: true });
        if (b.dataset.goTab === 'assignments' && b.dataset.goEmp) focusPlanStep(b.dataset.goEmp);
      }
      else if (b.dataset.planOpen !== undefined) { showTab('assignments', { reveal: true }); assignments.reveal(); }
      else if (b.dataset.sideEmp) selectFromSide(b.dataset.sideEmp);
      else if (b.dataset.career !== undefined) startCareer();
      else if (b.dataset.careerChart !== undefined) { careerChartOpen = !careerChartOpen; renderResult(); }
      else if (b.dataset.careerCancel !== undefined) { stopCareer(careerJob); renderResult(); refreshHandPreview(); }
      else if (b.dataset.took !== undefined) takeSlot(+b.dataset.took);
      else if (b.dataset.reload !== undefined && team) { clearToolCache(); runLoad(team.username); }
      else if (b.dataset.confirm !== undefined) confirmTaken(input.pick);
      else if (b.classList.contains('tr-use') && b.dataset.id) selectEmployee(b.dataset.id, 'train');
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

    if ($recruit) {
      renderRecruitForm();
      $recruit.addEventListener('input', ev => {
        const t = ev.target;
        if (t.dataset.c !== undefined) {
          recruit.company = recruitEntry().company._id;
        }
        if (!t.dataset.k) return;
        const i = +t.dataset.c, k = t.dataset.k, c = handOf(recruit.company)[i];
        c[k] = t.value;
        if (k === 'rarity' || k === 'gender' || k === 'trait') {
          // What the card offers changes: draw it again, keeping the focus.
          fitCand(c, k);
          saveRecruit();
          const focus = document.activeElement?.id;
          renderRecruitForm();
          if (focus) document.getElementById(focus)?.focus();
          return;
        }
        if (k === 'expect') t.className = expectTone(t.value);
        if (CAND_STEPS[k]) { const $pts = document.getElementById(`tr-cand-pts-${i}`); if ($pts) $pts.innerHTML = pointsHtml(c); }
        saveRecruit(); renderRecruitResult();
      });
      // On a focused picker, its key (C, U, R, E, L; M, F; 5–9, 0) picks and
      // moves to the card's next field, so a card can be typed in without the
      // mouse. A pick may draw the card again, so the next field is found by
      // its id first.
      $recruit.addEventListener('keydown', ev => {
        const t = ev.target;
        if (t.type !== 'radio' || !t.dataset.k || ev.ctrlKey || ev.metaKey || ev.altKey) return;
        const card = t.closest('.tr-cand');
        const group = [...card.querySelectorAll(`input[name="${t.name}"]`)];
        const keys = CAND_PICKS[t.dataset.k]?.keys;
        const to = keys && group.find(r => r.value === keys[ev.key.toLowerCase()] && !r.disabled);
        if (!to) return;
        ev.preventDefault();
        // One stop per field: a group's checked radio (or its first enabled one).
        const stopOf = x => card.querySelector(`input[name="${x.name}"]:checked`) || card.querySelector(`input[name="${x.name}"]:not(:disabled)`);
        const stops = [...card.querySelectorAll('select, input')].filter(x => x.type !== 'radio' || stopOf(x) === x);
        const next = stops[stops.findIndex(x => x.name ? x.name === t.name : x === t) + 1];
        const nextGroup = next?.type === 'radio' ? next.name : null, nextId = next?.id;
        to.checked = true;
        to.dispatchEvent(new Event('input', { bubbles: true }));
        const target = nextGroup ? document.querySelector(`input[name="${nextGroup}"]:checked`) || document.querySelector(`input[name="${nextGroup}"]:not(:disabled)`) : document.getElementById(nextId);
        target?.focus();
      });
      $recruit.addEventListener('click', ev => {
        const t = ev.target.closest('button'); if (!t) return;
        if (t.dataset.rStep) {
          const [i, k, dir] = t.dataset.rStep.split(':');
          const c = handOf(recruit.company)[+i];
          c[k] = String(stepValue(k, c[k], +dir));
          const $in = document.getElementById(`tr-c${i}-${k}`);
          if ($in) $in.value = c[k];
          const $pts = document.getElementById(`tr-cand-pts-${i}`);
          if ($pts) $pts.innerHTML = pointsHtml(c);
          saveRecruit(); renderRecruitResult();
          return;
        }
        if (t.dataset.rToggle !== undefined || t.dataset.rAll !== undefined || t.dataset.rInto) {
          if (t.dataset.rToggle !== undefined) intoUi = { open: !intoUi.open, all: false };
          else if (t.dataset.rAll !== undefined) intoUi.all = true;
          else { recruit.company = t.dataset.rInto; intoUi = { open: false, all: false }; saveRecruit(); }
          renderRecruitForm();
          // The focus stays on the header's toggle, or the list's next row.
          ($recruit.querySelector(t.dataset.rAll !== undefined ? '.tr-into-row:nth-of-type(6)' : '[data-r-toggle]') || $recruit.querySelector('[data-r-toggle]'))?.focus();
          return;
        }
        if (t.dataset.rUndo !== undefined) recruit.rerolls = Math.max(0, recruit.rerolls - 1);
        else if (t.dataset.rRerolled !== undefined) { recruit.rerolls++; delete recruit.hands[recruit.company]; }
        else if (t.dataset.rClear !== undefined) delete recruit.hands[recruit.company];
        else return;
        saveRecruit(); renderRecruitForm();
        // The reroll count prices Next actions' Recruit rows and Keep or replace too.
        if (t.dataset.rClear === undefined) { renderTeam(); renderFire(); }
        // Keep the focus on the button pressed (Undo goes with the count: then "I rerolled").
        const again = ['rRerolled', 'rClear', 'rUndo'].find(k => t.dataset[k] !== undefined);
        const attr = again.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
        ($recruit.querySelector(`[data-${attr}]`) || $recruit.querySelector('[data-r-rerolled]'))?.focus();
      });
      trpc('country.getAllCountries', {}, { retry: true })
        .then(list => { countries = (list || []).map(c => ({ _id: c._id, name: c.name })).sort((a, b) => a.name.localeCompare(b.name)); })
        .catch(err => { console.warn('[training] countries failed', err); countries = []; })
        .finally(renderRecruitForm);
    }

    refreshMarket().finally(() => { assignments.refresh(); assignments.run({ auto: true }); renderResult(); renderTeam(); renderRecruitForm(); renderFire(); renderPicker(); });
    setInterval(() => {
      if (syncDay()) {
        renderRecruitForm();
        if (team) runLoad(team.username);
      }
      updateEnergyTile();
      if (Date.now() - lastSync >= SYNC_EVERY_MS) syncSelected();
    }, 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncSelected(); });
    window.addEventListener('focus', () => syncSelected());
    mounted = true;
  }

  return {
    summary,
    // The account's tool history (cached per account), for Top Products' switch model.
    loadToolLog,
    // fn(snapshot) on every Overview redraw (prices, planner); returns an unsubscribe.
    watch(fn) { watchers.add(fn); return () => watchers.delete(fn); },
    activate(params, { refresh = false } = {}) {
      if (!mounted) mount();
      // A dashboard preload is not a visit to Employee Training.
      const notice = document.getElementById('tr-experiment');
      try {
        notice.open = !localStorage.getItem('tr-experiment-seen');
        localStorage.setItem('tr-experiment-seen', '1');
      } catch { notice.open = true; }
      const u = params?.get('u') || '';
      const tab = params?.get('tab');
      view.tab = Object.hasOwn(panels, tab) ? tab : 'overview';
      const mode = params?.get('view');
      view.mode = ['planner', 'train', 'hire', 'employees', 'companies'].includes(mode) ? mode : panels[view.tab]?.[0] || 'planner';
      view.item = params?.get('item') || null;
      view.restore = true;
      const emp = params?.get('emp') || null;
      // The router puts the active player in the link when there is one.
      const who = u;
      if (!$username.value) $username.value = who;
      if (who && (refresh || who.toLowerCase() !== team?.username?.toLowerCase())) { view.emp = emp; runLoad(who); return; }
      if (!team) return;
      if (emp && emp !== input.pick && findEmployee(emp)) useEmployee(emp);
      showTab(view.tab);
    },
  };
})();
