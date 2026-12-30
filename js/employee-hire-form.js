/*
 *  EMPLOYEE HIRE FORM  (#training, the Hire tab)
 *  Which candidate of a paid hand to hire, and where: the recruiting slots
 *  can't be read with an API key (getCandidates is session-only), so
 *  candidates are typed in from their cards. Each is priced like a hire
 *  (EmployeeSummary's priceCandidate) in the chosen company, plus what
 *  their nationality, gender, Production and wage do to the traits of the
 *  coworkers they'd join. The verdict weighs the best one against
 *  rerolling the hand until someone clears the bar.
 *
 *  create($body, host): draws in `$body`. The host says what is loaded,
 *  read whenever it is needed, and hears what the form changes:
 *    actions          EmployeeSummary.create's, for the same team
 *    team, market, taken   as there
 *    countries        [{ _id, name }] by name, or null until loaded
 *    rank('swaps')    the pricer's priority for the swaps into full companies
 *    onRerolls()      the count of today's rerolls changed
 *    inSteps(steps)   goes through a generator's steps with the page
 *                     answering in between, and onPlaces() what hires are
 *                     worth is in: placesLanded(). Without them it is worked
 *                     out as the form draws
 *    ui               how the page shows things: esc, help, productName,
 *                     productIcon, companyColour, disabledTag, gameIcon,
 *                     argText, moneyOf, pricesNote, toolboxHelp
 */
const EmployeeHireForm = (() => {
  const node = typeof module !== 'undefined' && typeof require === 'function';
  const EC = node ? require('./employee-core.js') : EmployeeCore;
  const Summary = node ? require('./employee-summary.js') : EmployeeSummary;
  const { busyBar, timedBar, isWhole } = node ? require('./employee-assignments.js') : EmployeeAssignments;
  const { STAT } = node ? require('./employee-hand-view.js') : EmployeeHandView;
  const { num: figure } = node ? require('./figures.js') : Figures;
  const { RARITY_NAME, NEW_HIRE_HAPPINESS, respHappiness, candResponsibility, numOrNull, tierOf, stat, maxStat, candMissing,
    traitName, namesOf, todayUtc, objectId, canAct, headcountCap, plural, signedPP, keepVerdict, lockOf, keepWhy, overDays, nextPrice } = Summary;

  // Typed cards are kept for the browser session only: a hand is decided on
  // within the day, and an old draft read back later would look like game data.
  // The game deals a paid hand per company, so each company has its own typed
  // hand; the rerolls count is the account's, as its energy is, and so is
  // the whole record: looking at another player leaves it alone.
  const recruitKey = account => `tr-recruit-v2:${account}`;
  const SLOTS = 3;   // a paid hand deals 3 candidates
  const LETTERS = 'ABC';
  // A candidate's fields, as EmployeeSummary reads them (its dealt candidate).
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
    rarity: { label: 'Rarity', opts: EC.RARITIES.map(r => [r, RARITY_NAME[r][0], RARITY_NAME[r]]),
      keys: Object.fromEntries(EC.RARITIES.map(r => [r[0], r])) },
    gender: { label: 'Gender', opts: [['male', '♂ Male'], ['female', '♀ Female']], keys: { m: 'male', f: 'female' } },
    potential: { label: 'Potential', icon: 'potential',
      get opts() {
        const tiers = EC.CFG.recruiting.tiers;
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

  function create($body, host) {
    const { actions } = host;
    const { newcomerImpact, hireImpact, plannedStaff, roomPlanned, onceOf, onceText, closes, energyValue, prepareCardPricing, plannerSettings, keepRows, placements, companyName, scoutsLeft, hirePlaces, handVerdict, benchVerdict, isOff, actsHere } = actions;
    const { esc, help, productName, productIcon, companyColour, disabledTag, gameIcon, argText, moneyOf, pricesNote, toolboxHelp } = host.ui;

    // The account's record: the company the form is on, its typed hands, the
    // day's rerolls, and who worked for it at the last load (`seen`).
    function loadRecruit() {
      const fresh = { company: '', day: todayUtc(), rerolls: 0, hands: {}, seen: null };
      // Drafts once kept across days in localStorage are dropped.
      try { localStorage.removeItem('tr-recruit-v1'); } catch { /* storage blocked */ }
      try {
        const saved = JSON.parse(sessionStorage.getItem(recruitKey(account)) || 'null');
        if (!saved) return fresh;
        const hands = Object.fromEntries(Object.entries(saved.hands && typeof saved.hands === 'object' ? saved.hands : {}).map(([id, list]) => [id, savedHand(list)]));
        // Rerolls restart at 00:00 UTC; the typed hands stay (a paid hand doesn't expire).
        return { ...fresh, company: saved.company || '', seen: Array.isArray(saved.seen) ? saved.seen : null, hands, rerolls: saved.day === fresh.day ? saved.rerolls || 0 : 0 };
      } catch { return fresh; }
    }
    // The hand typed for a company, blank until something is typed.
    const handOf = id => (recruit.hands[id] ??= blankHand());
    const isBlank = cands => cands.every(c => CAND_FIELDS.every(k => c[k] === ''));
    let account = host.team?.userId ?? '';
    let recruit = loadRecruit();
    function syncDay() {
      const day = todayUtc();
      if (recruit.day === day) return false;
      recruit.day = day;
      recruit.rerolls = 0;
      actions.newDay();
      saveRecruit();
      return true;
    }
    const saveRecruit = () => {
      const hands = Object.fromEntries(Object.entries(recruit.hands).filter(([, h]) => !isBlank(h)));
      try { sessionStorage.setItem(recruitKey(account), JSON.stringify({ ...recruit, hands })); } catch { /* storage blocked */ }
    };

    const countryName = id => host.countries?.find(c => c._id === id)?.name || 'Unknown';

    // The company the Hire form is for. Only called with a team loaded, and a
    // loaded team always has a company: loadTeam refuses an account without one.
    const recruitEntry = () => host.team.companies.find(x => x.company._id === recruit.company)
      || host.team.companies.find(x => x.employees.length < headcountCap(x.company)) || host.team.companies[0];

    // The coworker traits a typical newcomer (a local man, average
    // Production) holds back here (with everyone but `without`), as text;
    // none when they help on balance.
    function typicalHireHarm(entry, without = null) {
      if (!host.market?.ppValue) return [];
      const production = 2.5;
      const { value, notes } = newcomerImpact(entry, { gender: 'male', nationality: entry.region?.country, production,
        wage: production / EC.CFG.outputDivisor * host.market.ppValue }, without);
      return value < 0 ? notes : [];
    }

    // What a newcomer's gender, nationality and Production do to this
    // company's coworker traits (all but `without`, if given), where the
    // difference is worth noticing: [{ want, why, value }], biggest first.
    // Instead of `without`, the company is as today; for a free slot, as the
    // plan leaves it. A
    // Man Hater wants a woman, a Nationalist a local, a Cosmopolitan a
    // nationality the company lacks.
    const PREF_MIN = 10;   // PP
    function hirePrefs(entry, without = null) {
      const employees = without ? entry.employees.filter(x => x._id !== without._id) : plannedStaff(entry);
      const impact = newcomer => without ? newcomerImpact(entry, newcomer, without) : hireImpact(entry, newcomer);
      if (!employees.length || !host.market?.ppValue) return [];
      const local = entry.region?.country;
      const at = ({ gender = 'male', nationality = local, production = 2.5 }) =>
        impact({ gender, nationality, production, wage: production / EC.CFG.outputDivisor * host.market.ppValue });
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
    const prefsHtml = (prefs, head, cls = '') => prefs.length ? `<div class="tr-hire-prefs${cls}"><span>${head}</span><ul>${prefs.map(x => `<li><strong>${esc(x.want[0].toUpperCase() + x.want.slice(1))}</strong> <small>${esc(x.why)}</small></li>`).join('')}</ul></div>` : '';

    // The company's country and the nationalities already on the team come
    // first: most candidates are one of those.
    function natOptions(selected, entry) {
      if (!host.countries) return '<option value="">Loading countries…</option>';
      const byId = new Map(host.countries.map(n => [n._id, n]));
      // The team's nationalities, the most held first.
      const counts = new Map();
      for (const x of host.team.companies.flatMap(x => x.employees)) if (x.nationality) counts.set(x.nationality, (counts.get(x.nationality) || 0) + 1);
      const mix = [...counts].sort((a, b) => b[1] - a[1]).map(([n]) => n);
      const common = [...new Set([entry.region?.country, ...mix])].filter(id => byId.has(id));
      let marked = false;
      const opt = n => {
        const sel = !marked && n._id === selected;
        if (sel) marked = true;
        return `<option value="${n._id}"${sel ? ' selected' : ''}>${esc(n.name)}</option>`;
      };
      const top = common.map(id => opt(byId.get(id))).join('');
      return `<option value="">Choose…</option>${top ? `<optgroup label="Common">${top}</optgroup><optgroup label="All countries">` : ''}${host.countries.map(opt).join('')}${top ? '</optgroup>' : ''}`;
    }
    // The second field Specialist and Diamond in the Rough take: the good, or
    // the stat, the card names for the trait.
    function traitArgField(c, i, entry, id) {
      const kind = EC.TRAIT[c.trait]?.arg;
      const option = (v, t) => `<option value="${esc(v)}"${c.traitArg === v ? ' selected' : ''}>${esc(t)}</option>`;
      if (kind === 'good') {
        const own = entry.company.itemCode;
        const goods = [...new Set((host.market?.list || []).map(p => p.code))].filter(g => g !== own).sort((a, b) => productName(a).localeCompare(productName(b)));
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
      const num = (k, label, attrs, { cls = '', suffix = '' } = {}) => `<label class="tr-field${cls}" for="${id(k)}"><span>${label}</span>${suffix ? '<span class="tr-suffixed">' : ''}<input id="${id(k)}" type="number" data-c="${i}" data-k="${k}" value="${esc(String(c[k]))}" ${attrs} />${suffix ? `<span aria-hidden="true">${suffix}</span></span>` : ''}</label>`;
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
          <div class="tr-step"><button type="button" tabindex="-1" data-r-step="${i}:${k}:-1" aria-label="Less ${s.label}">−</button><input id="${id(k)}" type="number" data-c="${i}" data-k="${k}" value="${esc(String(c[k]))}" min="${s.min}" max="${s.max}" step="${s.step}" inputmode="numeric" /><button type="button" tabindex="-1" data-r-step="${i}:${k}:1" aria-label="More ${s.label}">+</button></div></div>`;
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
          <option value="">Not entered (the rarity's average)</option>${traits.map(t => `<option value="${t.code}"${c.trait === t.code ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>
        ${traitArgField(c, i, entry, id)}
        <div class="tr-cand-wage">
          ${num('wage', `${gameIcon('wage')}Wage /day`, 'min="0" step="any" inputmode="decimal"')}
          ${num('expect', `${gameIcon('negotiation')}Wage expectation`, `step="0.1" inputmode="decimal" class="${expectTone(c.expect)}"`, { suffix: '%' })}
        </div>
        <div class="tr-cand-res" id="tr-cand-res-${i}"></div>
      </article>`;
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
    // once per company, team, prices, day, plan and value of energy, on the
    // team the keep verdicts go by. Nobody the plan moves, and no company it
    // leaves with a free slot.
    // { map: id -> { here, there }, pending }.
    let movesJob = null, movesMemo = { key: null, map: new Map() };
    function swapSides(into) {
      if (!host.team || !host.market?.ppValue || host.taken.size) return { map: new Map() };
      const alt = energyValue().value, pricer = prepareCardPricing();
      const key = JSON.stringify(['moves', into, objectId(host.team), objectId(host.market), alt, todayUtc(), plannerSettings(), pricer.generation, actions.hireKey]);
      if (movesMemo.key === key) return movesMemo;
      const employees = host.team.companies
        .filter(x => x.company._id !== into && !x.rosterMissing && !x.company.disabledAt && !closes(x.company._id) && x.employees.length >= headcountCap(x.company) && !roomPlanned(x))
        .flatMap(x => x.employees.filter(emp => canAct(emp, x) && plannedStaff(x).includes(emp) && !(Date.parse(emp.contractUntil) > Date.now()))
          .map(emp => ({ id: emp._id, company: x.company._id })));
      if (!employees.length) return (movesMemo = { key, map: new Map() });
      if (movesJob?.key !== key) {
        if (movesJob) pricer.cancel(movesJob.key);
        const job = { kind: 'keep', subjectId: `moves:${into}`, company: into, into, alt, employees };
        movesJob = { key, batch: pricer.request(key, [job], host.rank('swaps')) };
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
    // moved or swapped. What the plan does first at that place is said too.
    function placeText(p, entry) {
      const co = x => `<strong>${esc(companyName(x.company))}</strong>`, once = p.once ? ` ${esc(onceText(p.once))}` : '';
      return p.kind === 'here' ? `in ${co(entry)}${once}`
        : p.trade ? `in ${co(p.entry)}: hire them, then swap them with ${esc(p.trade.name)}, whom the plan moves to ${co(entry)}`
        : p.kind === 'move' ? `in ${co(p.entry)}${once}: hire them, then move them there`
        : `in ${co(p.entry)}: hire them, then swap them with ${esc(p.emp.name)}, who moves to ${co(entry)}`;
    }

    // The company whose hand is typed, folded: its slots, what a paid hand is
    // worth (the same wherever it's bought) and where a new hire is worth
    // most. Change lists the companies with a free slot by what a new hire is
    // worth there, then the full ones, with whoever Keep or replace would
    // replace there. A slot the plan fills is no place to hire, and one it
    // frees is listed, though no hand can be paid for there yet.
    let intoUi = { open: false, all: false };
    const intoPips = x => {
      const cap = headcountCap(x.company), n = Math.min(cap, x.employees.length);
      return `<span class="tr-into-pips" role="img" aria-label="${n} of ${cap} slots filled">${Array.from({ length: cap }, (_, k) => `<i class="${k < n ? 'on' : ''}"></i>`).join('')}</span>`;
    };
    // Where hires go and what they are worth there (hirePlaces'): `pending`,
    // with no values yet, while the tables behind them are built.
    let inSteps = !!host.inSteps, building = false;
    function placesNow() {
      if (!inSteps || actions.placesKnown()) return hirePlaces();
      if (!building) {
        building = true;
        host.inSteps(actions.placesSteps()).catch(error => { console.warn('[hire] what hires are worth is worked out in one go', error); inSteps = false; })
          .finally(() => { building = false; host.onPlaces(); });
      }
      return Object.assign(actions.placesUnvalued(), { pending: true });
    }
    // They are in: what the cards hold and the focus stay as they are.
    function placesLanded() {
      const $into = $body.querySelector('.tr-into');
      if (!$into) return;
      const focused = $into.contains(document.activeElement);
      $into.outerHTML = hiringIntoHtml(recruitEntry(), placesNow());
      if (focused) $body.querySelector('[data-r-toggle]')?.focus();
      renderResult();
    }

    // Whom the plan moves into the last free slot of a place (hirePlaces'), as text.
    const takersText = p => namesOf(p.takers.map(emp => esc(emp.name)));
    const intoName = x => `<span class="tr-into-name"><i class="tr-into-dot" style="--co:${companyColour(x.company)}" aria-hidden="true"></i><span>${esc(companyName(x.company))}</span></span>`;
    const intoSub = (x, free = true) => `<span class="tr-into-sub">${productIcon(x.company.itemCode)}${intoPips(x)}${free ? `<span>${headcountCap(x.company) - x.employees.length} free</span>` : ''}${disabledTag(x.company)}</span>`;
    function hiringIntoHtml(entry, places) {
      const best = places.find(p => p.value != null);
      const { left, perDay } = scoutsLeft();
      const scout = !perDay ? '' : left ? `<span class="tr-badge tr-badge-train" title="Each of your Recruiters who works today scouts one hand a day for any of your companies, rolled as if you had 5 more Management levels. Your next Recruit is scouted, so the values here count its rarer candidates; it still costs its energy.">${left}/${perDay} ${perDay === 1 ? 'scout' : 'scouts'} left today</span>`
        : '<span class="tr-badge" title="Your Recruiters have scouted today\'s hands. Scouts refill at 00:00 UTC.">No scout left today</span>';
      const full = entry.employees.length >= headcountCap(entry.company);
      const value = full ? '<span class="tr-into-val tr-muted">Full</span>'
        : places.pending ? '<span class="tr-into-val tr-muted">Working out what a hire is worth…</span>'
        : best ? `<span class="tr-into-val"><strong>${signedPP(best.value)} PP</strong><small>${best.scout != null ? 'scouted, ' : ''}rerolled to the bar, after its energy</small></span>` : '';
      const home = places.find(p => p.entry === entry), trade = best?.once?.leaves.find(x => x.to === entry.company._id)?.emp;
      const once = best?.once ? ` ${esc(onceText(best.once))}` : '';
      const taken = home?.takers.length ? `The plan moves ${takersText(home)} here, which fills this company. `
        : closes(entry.company._id) ? 'The plan disables this company. ' : '';
      const where = full ? '' : best ? `<p class="tr-into-best">${taken}A new hire is worth most ${best.entry === entry ? `in this company${once}`
        : `in ${intoName(best.entry)}${trade ? `: hire them here, then swap them with ${esc(trade.name)}` : `${once}: hire them here, then move them there`}`}.</p>`
        : taken && !places.pending ? `<p class="tr-into-best">${taken}It leaves no other slot free for a hire.</p>` : '';
      const head = `<div class="tr-into-head">
          <span class="tr-into-label" id="tr-into-l">Recruiting in</span>
          <span class="tr-into-who">${intoName(entry)}${intoSub(entry, !full)}${scout ? `<span class="tr-into-tags">${scout}</span>` : ''}</span>
          ${value}
          <button type="button" class="tr-into-toggle" data-r-toggle aria-expanded="${intoUi.open}" aria-controls="tr-into-list">${intoUi.open ? 'Close' : 'Change'}</button>
        </div>${where}`;
      if (!intoUi.open) return `<div class="tr-into" aria-labelledby="tr-into-l">${head}</div>`;
      const max = Math.max(1e-9, ...places.map(p => p.value ?? 0));
      const shown = intoUi.all ? places : places.slice(0, 5);
      // A company that is full until the plan moves someone out has no hand to type yet.
      const isFull = x => x.employees.length >= headcountCap(x.company);
      const rows = shown.map((p, i) => `<${isFull(p.entry) ? 'div class="tr-into-row"' : `button type="button" class="tr-into-row" data-r-into="${p.entry.company._id}" aria-pressed="${p.entry === entry}"`}>
          <span class="tr-into-rank">${p.value == null ? '' : i + 1}</span>
          <span class="tr-into-who">${intoName(p.entry)}${intoSub(p.entry, !isFull(p.entry))}${p.once ? `<span class="tr-into-sub">${esc(onceText(p.once))}</span>` : ''}</span>
          <span class="tr-into-bar${p.value == null ? ' tr-into-none' : ''}" aria-hidden="true">${p.value == null ? '' : `<i style="width:${Math.max(2, Math.max(0, p.value) / max * 100).toFixed(1)}%"></i>`}</span>
          <span class="tr-into-num${p.value == null ? ' tr-into-note' : ''}">${p.value != null ? `${signedPP(p.value)} PP` : p.takers.length ? `the plan moves ${takersText(p)} here` : closes(p.entry.company._id) ? 'the plan disables it' : places.pending ? 'Working out…' : 'nobody works there'}</span>
        </${isFull(p.entry) ? 'div' : 'button'}>`).join('');
      const keep = keepRows();
      const fullRows = host.team.companies.filter(x => !x.rosterMissing && isFull(x) && !places.some(p => p.entry === x)).map(x => {
        const flagged = keep.filter(r => r.entry === x && actsHere(r) && ['fire', 'replace'].includes(keepVerdict(r)));
        const rows = flagged.filter(r => !lockOf(r.emp));
        const pick = rows.find(r => keepVerdict(r) === 'fire') || rows.reduce((a, r) => !a || r.gain > a.gain ? r : a, null);
        const act = pick ? `<button type="button" class="tr-link" data-go-tab="keep" data-go-emp="${pick.emp._id}">Replace ${esc(pick.emp.name)} →</button>`
          : `<span class="tr-muted">${keep.pending ? 'Working out…' : flagged.length ? 'nobody you can fire yet' : 'nobody worth replacing'}</span>`;
        return `<div class="tr-into-row tr-into-full"><span class="tr-into-rank"></span><span class="tr-into-who">${intoName(x)}${intoSub(x, false)}</span><span class="tr-into-bar"></span><span class="tr-into-num tr-into-note">${act}</span></div>`;
      }).join('');
      return `<div class="tr-into" aria-labelledby="tr-into-l">${head}
        <div class="tr-into-list" id="tr-into-list">
          ${places.length ? `<p class="tr-into-cap">Companies with a free slot${places.some(p => p.once) ? ', now or once the plan is carried out' : ''}, by what a new hire is worth there, rerolling until one clears the bar, after the energy. Pick one to type the hand you paid for there.</p>${rows}` : '<p class="tr-into-cap">No company has a free slot.</p>'}
          ${places.length > shown.length ? `<button type="button" class="tr-link tr-into-more" data-r-all>Show all ${places.length}</button>` : ''}
          ${fullRows ? `<p class="tr-into-cap">Full: replace someone first</p>${fullRows}` : ''}
        </div></div>`;
    }

    // Hiring needs a free Break Room slot: a full company fires first
    // (Keep or replace), reloads, then hires into the slot. The form is
    // hidden until an account loads and is priced against its companies,
    // so it waits for the team.
    let drawnFor = null;
    function render() {
      if (!host.team) return;
      drawnFor = actions.hireKey;
      const entry = recruitEntry();
      if (recruit.company !== entry.company._id) {
        recruit.company = entry.company._id;
        saveRecruit();
      }
      const full = entry.employees.length >= headcountCap(entry.company);
      let body;
      if (entry.rosterMissing || host.taken.size) {
        body = `<p class="tr-warn">${entry.rosterMissing ? 'This employee list did not load.' : 'A training choice needs fresh game data.'} <button type="button" class="tr-link" data-reload>Reload</button> before comparing hires.</p>`;
      } else if (full && roomPlanned(entry)) {
        body = `<div class="tr-verdict muted"><span class="tr-verdict-take">${esc(companyName(entry.company))} is full for now</span>
          <small>A slot is free here ${esc(onceText(onceOf(entry)))}. Follow the plan first (<button type="button" class="tr-link" data-go-tab="assignments">see the plan</button>), <button type="button" class="tr-link" data-reload>reload</button>, then type the candidates in here.</small></div>`;
      } else if (full) {
        const rows = keepRows().filter(r => r.entry === entry && actsHere(r));
        const weakest = rows.reduce((a, r) => !a || r.gain > a.gain ? r : a, null);
        body = `<div class="tr-verdict muted"><span class="tr-verdict-take">${esc(companyName(entry.company))} is full</span>
          <small>A full company can't hire. Fire someone first, <button type="button" class="tr-link" data-reload>reload</button>, then type the candidates in here.${weakest ? ` Most worth replacing here: <button type="button" class="tr-link" data-go-tab="keep" data-go-emp="${weakest.emp._id}">${esc(weakest.emp.name)}</button> (${esc(keepWhy(weakest))}).` : ''}</small></div>`;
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
      const places = placesNow();
      // Nothing to look for where the plan leaves no slot: a hire goes elsewhere.
      const prefs = prefsHtml(places.find(p => p.entry === entry)?.takers.length || closes(entry.company._id) ? [] : hirePrefs(entry), 'Look for', ' tr-look-for');
      $body.innerHTML = `
        ${help('How candidates are valued', `<p>Each candidate is worth their output after wages until retirement and the toolboxes their Luck finds, plus their trait, their trainings and what they change for the coworkers' traits. ${toolboxHelp()} The happiness on the card lasts. What it has above 50 is their Personal morale, which never wears off. Each point of happiness above 50 adds 1% to output. Once hired, they also share what everyone in the company loses, such as to Employee tax.</p><p>Type in what the card shows. Wage expectation is the coloured % on the card: enter it, the wage per day, or both; either is enough. The rarity, from Common to Legendary, sets how many stat points a candidate has (each stat at least 1) and their Potential, and only Common and Uncommon candidates can have a negative trait, so the form checks the card against it. A trait or Potential not entered counts as the average a candidate of that rarity rolls. Specialist adds only when its good is the company's. Misogynist, Man Hater, Girl Power and Band of Brothers count the coworkers of each gender. Each training counts only what it earns beyond the same 10 energy spent elsewhere.</p><p>Each company has its own hand: Recruit there costs 10 energy for a hand of 3 candidates, hiring one of them is free, and Reroll all deals a new hand for 10 energy. Who is dealt doesn't depend on the company, and moving an employee is free, so each candidate is valued wherever they'd earn most: in the company you recruited in, moved on to another company with a free slot, or swapped into a full company for one of its employees, who then takes the slot you hired into. A swap counts what the swapped employee loses by moving. A move that pays on its own isn't counted for the candidate: it pays whoever you hire, and the plan report suggests it. The plan counts as done: a candidate is valued beside the coworkers it leaves in a company, a slot it fills is no place to hire, and one it frees is. Each place is charged what its slot would earn anyway for the days the hire holds it, so a long working life doesn't win on its own.</p><p>The bar is where rerolling stops paying: a new hand's best candidate beats it, on average, by less than what the reroll's energy would earn otherwise. It is measured in the company where a new hire is worth most. Each card's meter shows how many new hands' best candidates it beats, with the bar as a dashed line. Press I rerolled when you reroll: rerolls use up the day's spare energy, so later ones are priced higher and the bar falls.</p>`)}
        ${hiringIntoHtml(entry, places)}
        ${prefs}
        ${body}`;
      if (!full) renderResult();
    }

    // Drawn again, with the focus where it was.
    function redraw() {
      const focus = document.activeElement?.id;
      render();
      if (focus) document.getElementById(focus)?.focus();
    }

    function missingHtml(c) {
      const need = candMissing(c);
      return need.length ? `<small class="tr-muted">Still to enter: ${esc(need.join(', '))}.</small>` : '';
    }
    const pct = p => `${Math.round(p * 100)}%`;
    // Where a candidate sits among new hands' best, `at`, against the `bar`
    // (null when no hand reaches one), both 0 to 1.
    const meterHtml = (at, bar, clears, rarity) => `<div class="tr-meter" role="img" aria-label="Better than the best of ${pct(at)} of new hands${bar == null ? '' : `; the bar is at ${pct(bar)}`}"${bar == null ? '' : ` style="--bar:${(bar * 100).toFixed(1)}%"`}>${bar == null ? '' : '<b></b>'}<i style="left:${(at * 100).toFixed(1)}%" data-rarity="${rarity}"></i></div>
          <div class="tr-meter-cap"><span>Better than the best of ${pct(at)} of new hands</span>${bar == null ? '' : clears ? '<span class="tr-pos">clears the bar</span>' : '<span>below the bar</span>'}</div>`;
    function renderResult() {
      const $verdict = document.getElementById('tr-recruit-verdict');
      if (!$verdict) return;
      if (!host.market?.ppValue) { $verdict.innerHTML = host.market ? pricesNote() : '<div class="tr-verdict muted">Loading prices…</div>'; return; }
      const entry = recruitEntry();
      const cands = handOf(entry.company._id);
      if (!entry.rosterMissing && isOff(entry.company._id)) { renderBench(entry, cands, $verdict); return; }
      const alt = energyValue();
      const places = placesNow();
      if (places.pending && cands.some(c => !candMissing(c).length)) {
        cands.forEach((c, i) => {
          document.getElementById(`tr-cand-${i}`).classList.remove('best');
          document.getElementById(`tr-cand-res-${i}`).innerHTML = missingHtml(c);
        });
        $verdict.innerHTML = `<div class="tr-verdict muted"><span class="tr-verdict-take">Working out what new hands are worth…</span>${busyBar()}</div>`;
        return;
      }
      const sides = swapSides(entry.company._id);
      const options = cands.map(c => candMissing(c).length ? [] : placementsOf(c, entry, alt.value, places, sides));
      // Candidates compare by surplus against new hands, and the best against
      // the bar to reroll to (handVerdict).
      const hand = handVerdict(cands, entry, { options });
      const { ready, fresh, run, prices, reachable } = hand;
      const part = (label, x, note = '') => Math.abs(x) < 0.5 && !note ? '' : `<li><span>${label}${note ? ` <em>${esc(note)}</em>` : ''}</span><strong>${signedPP(x)}</strong></li>`;
      cands.forEach((c, i) => {
        const $card = document.getElementById(`tr-cand-${i}`);
        const $res = document.getElementById(`tr-cand-res-${i}`);
        $card.classList.remove('best');
        const x = ready.find(r => r.i === i);
        if (!x || !fresh) { $res.innerHTML = missingHtml(c); return; }
        const { p } = x, v = p.v;
        const days = EC.workingDays({ age: numOrNull(c.age) });
        const wagePct = Math.round((v.reading - 1) * 1000) / 10;
        const wageText = `Wage expectation ${wagePct > 0 ? '+' : wagePct < 0 ? '−' : ''}${figure(Math.abs(wagePct))}%`;
        // The card's happiness, less what everyone in the company loses for good.
        const shown = +c.happiness, loss = Math.round(shown - v.happiness);
        const there = p.kind === 'here' ? 'this' : 'that';
        const happyText = loss >= 1 ? `happiness ${Math.round(v.happiness)} there (${shown} on the card, less ${loss} that everyone in ${there} company loses, such as to Employee tax)` : `happiness ${Math.round(v.happiness)}`;
        const money = moneyOf(v.total);
        const at = hand.rank(x.s), bar = reachable ? hand.rank(run.bar) : null;
        const meter = meterHtml(at, bar, x.s >= run.bar, c.rarity);
        const gain = x.here ? p.s - x.here.s : 0;
        const where = p.kind === 'here' ? '' : `<div class="tr-cand-place">Worth most ${placeText(p, entry)}${gain >= 0.5 ? ` (<span class="tr-pos">${signedPP(gain)} PP</span> over keeping them in ${esc(companyName(entry.company))})` : ''}.</div>`;
        const arg = c.trait && c.traitArg ? argText({ code: c.trait, arg: c.traitArg }) : '';
        $res.innerHTML = `
          <div class="tr-cand-total"><strong class="${v.total < 0 ? 'tr-neg' : ''}">${signedPP(v.total)} PP</strong>${money ? ` <span class="tr-muted">≈ ${money}</span>` : ''}</div>
          ${where}
          ${meter}
          <details class="tr-cand-why"><summary>Breakdown${p.kind === 'here' ? '' : `, in ${esc(companyName(p.entry.company))}`}</summary><ul class="tr-cand-parts">
            ${part('Output after wages', v.output)}
            ${part('Trait', v.trait, c.trait ? `${traitName(c.trait)}${arg}` : `average ${RARITY_NAME[c.rarity]} roll`)}
            ${part('Trainings', v.potential, numOrNull(c.potential) != null ? `potential ${c.potential}` : `average ${RARITY_NAME[c.rarity]} potential`)}
            ${part('Coworkers\' traits', v.coworkers.value, v.coworkers.notes.join(', '))}
            ${p.kind === 'swap' ? part(`${esc(p.emp.name)} moving to ${esc(companyName(entry.company))}`, p.swap, 'what they lose by moving, each slot\'s earnings taken off') : ''}
            ${part('Less the slot\'s own earnings', x.s - v.total - p.swap, `${plural(days, 'working day')} at what a slot earns`)}
            <li class="tr-keep-sum"><span>Against new hands <em>what the meter ranks</em></span><strong>${signedPP(x.s)} PP</strong></li>
          </ul>
          <small class="tr-muted">${esc(wageText)} · ${esc(happyText)} · works ${PLACE_TEXT[v.place] || 'there'}</small></details>`;
      });

      if (!ready.length || !fresh) { $verdict.innerHTML = '<div class="tr-verdict muted">Enter each candidate\'s rarity, age, wage, nationality and stats to compare them.</div>'; return; }
      const best = hand.best;
      if (best.p.v.total >= 0 && hand.take !== 'noslot') document.getElementById(`tr-cand-${best.i}`).classList.add('best');
      const name = `Candidate ${LETTERS[best.i]}`;
      let take, why;
      if (hand.take === 'reroll') {
        const n = hand.n;
        take = 'Reroll (10 energy)';
        why = `${ready.length > 1 ? 'None of these candidates clears' : `${name} doesn't clear`} the bar, a candidate better than the best of ${pct(hand.rank(run.bar))} of new hands. Reroll until one does: about ${plural(n, 'reroll')}${overDays(run.empty)} (${n * 10} energy).`;
      } else if (hand.take === 'noslot') {
        const home = places.find(p => p.entry === entry);
        take = 'No slot to hire into';
        why = `The plan ${home?.takers.length ? `moves ${takersText(home)} into ${esc(companyName(entry.company))}` : `disables ${esc(companyName(entry.company))}`} and leaves no other slot free. The cards show what each candidate would be worth here ${home?.takers.length ? `instead of ${esc(home.without.name)}` : 'if it stayed on'}.`;
      } else if (hand.take === 'empty') {
        take = 'Leave the slot empty';
        why = 'None of these candidates would earn more than they cost, and a reroll is unlikely to find one who does by enough to pay for it.';
      } else {
        const once = best.p.once && !best.p.trade ? ` ${esc(onceText(best.p.once))}` : '';
        const then = best.p.trade ? `, then swap them with ${esc(best.p.trade.name)} in ${esc(companyName(best.p.entry.company))}`
          : best.p.kind === 'move' ? `, then move them to ${esc(companyName(best.p.entry.company))}${once}`
          : best.p.kind === 'swap' ? `, then swap them with ${esc(best.p.emp.name)} in ${esc(companyName(best.p.entry.company))}` : '';
        take = `Hire ${name}${then}`;
        why = `${ready.length > 1 ? `${name} is the best of these candidates and clears` : `${name} clears`} the bar: better than the best of ${pct(hand.rank(best.s))} of new hands, against ${pct(hand.rank(run.bar))} to clear it.`;
        if (best.p.kind !== 'here' && best.here) why += ` They're worth ${signedPP(best.p.s - best.here.s)} PP more there than kept in ${esc(companyName(entry.company))}.`;
      }
      const gender = best.p.kind === 'here' && hand.take !== 'noslot' && hirePrefs(entry).find(x => x.want === 'a woman' || x.want === 'a man');
      const missing = gender && !ready.some(x => cands[x.i].gender === (gender.want === 'a woman' ? 'female' : 'male'));
      if (missing) why += ` This company would do better with ${gender.want} (because of ${esc(gender.why.split(': ').slice(1).join(': '))}), and none of these candidates is one.`;
      const swaps = sides.pending ? ' Swaps into full companies are still being worked out.' : '';
      const note = `Each reroll is priced at what its 10 energy would earn otherwise: your spare energy's own work first, then the trainings it would pay for, least valuable first (the next reroll's ${signedPP(nextPrice(prices))} PP). When that gets dear, rerolling can wait for tomorrow's spare energy instead, the slot empty for the day (${signedPP(fresh.rate)} PP a day). So the bar falls as rerolls use up today's energy, and when energy is scarce.${swaps}`;
      $verdict.innerHTML = `<div class="tr-verdict${best.p.v.total < 0 || hand.take === 'noslot' ? ' muted' : ''}"><span class="tr-verdict-take">${take}</span><small>${why}</small></div>${hand.take === 'noslot' ? '' : `
        <p class="tr-calc-sub">${note}</p>`}`;
    }

    // How many of the new hands' candidates are judged, in words; and the
    // bar on screen moved on to it, without drawing the rest again.
    const judgedText = ({ done, of }) => ` · ${done} of ${of}`;
    function judged(done, of) {
      const $says = document.querySelector('[data-judged]'), $bar = $says?.closest('.tr-verdict').querySelector('.tr-refine-bar > i');
      if (!$bar) return;
      $says.textContent = judgedText({ done, of });
      $bar.style.width = `${(100 * done / of).toFixed(1)}%`;
    }

    // A hand dealt where nobody works once the plan is carried out: each
    // candidate by what the plan makes of them, against new hands judged
    // the same way (benchVerdict), which take a few seconds the first time.
    function renderBench(entry, cands, $verdict) {
      const hand = benchVerdict(cands, entry);
      const here = esc(companyName(entry.company));
      const over = hand.days ? ` over ${plural(hand.days, 'day')}` : '';
      const bar = hand.reachable ? hand.rank(hand.run.bar) : null;
      // A card just changed is weighed again elsewhere, in a moment for most
      // teams: what it said before stays till then, dimmed, and so does the verdict.
      const again = hand.asked.length && hand.judged.done === hand.judged.of;
      const dim = $el => { for (const $x of $el.children) $x.classList.add('tr-judging'); };
      const held = again && $verdict.querySelector('[data-benched]');
      cands.forEach((c, i) => {
        const $card = document.getElementById(`tr-cand-${i}`), $res = document.getElementById(`tr-cand-res-${i}`);
        if (!held) $card.classList.remove('best');
        const x = hand.ready.find(r => r.i === i);
        if (!x && hand.asked.includes(i)) {
          if (!$res.querySelector('.tr-cand-total')) { $res.innerHTML = '<div class="tr-meter-cap"><span>Judging…</span></div>'; return; }
          dim($res);
          // It takes seconds for the largest teams: then the card says so.
          setTimeout(() => { const $says = $res.querySelector('.tr-meter-cap.tr-judging > span'); if ($says) $says.textContent = 'Judging…'; }, 800);
          return;
        }
        if (!x) { $res.innerHTML = missingHtml(c); return; }
        const { p } = x, money = moneyOf(x.s), there = esc(companyName(p.entry.company));
        const where = x.s <= 0 ? 'Your plan has no use for them: they would wait on the bench.'
          : p.entry === entry ? `Your plan would put them to work here, with ${here} turned on.`
          : p.emp ? `Your plan would swap them with ${esc(p.emp.name)} in ${there}.` : `Your plan would move them to ${there}${p.full ? ', full today, once others have moved' : ''}.`;
        const at = hand.rank ? hand.rank(x.s) : null;
        const meter = at == null ? '<div class="tr-meter-cap"><span>Judging new hands…</span></div>'
          : meterHtml(at, bar, x.s > 0 && x.s >= hand.run.bar, c.rarity);
        $res.innerHTML = `
          <div class="tr-cand-total"><strong>${signedPP(x.s)} PP</strong>${money ? ` <span class="tr-muted">≈ ${money}</span>` : ''} <span class="tr-muted">to your plan${over}</span></div>
          <div class="tr-cand-place">${where}</div>
          ${meter}`;
      });
      // Whole candidates are weighed once the plan is there.
      if (!hand.ready.length && !(hand.pending && cands.some(c => !candMissing(c).length))) {
        $verdict.innerHTML = `<div class="tr-verdict muted">${hand.planned || hand.pending ? 'Enter each candidate\'s rarity, age, wage, nationality and stats to compare them.' : 'Your team could not be planned, so this hand can\'t be judged.'}</div>`;
        return;
      }
      const note = `${Summary.companyOff(entry) ? `${here} is disabled` : `Your plan disables ${here}`}: a hire there waits on the bench, paid nothing and not ageing, until your plan swaps them into a working company. So each candidate is worth what your plan gains with them on the bench${over}, moved or swapped for anyone, working or benched, and rerolling is judged against new hands worked out the same way.`;
      if (held) { dim($verdict); return; }
      if (again) {
        $verdict.innerHTML = `<div class="tr-verdict muted"><span class="tr-verdict-take">Judging ${hand.asked.length > 1 ? 'the candidates' : `Candidate ${LETTERS[hand.asked[0]]}`}…</span>${busyBar()}<small>Your plan is worked out again with ${hand.asked.length > 1 ? 'each of them' : 'them'}.</small></div><p class="tr-calc-sub">${note}</p>`;
        return;
      }
      if (hand.pending) {
        $verdict.innerHTML = `<div class="tr-verdict muted"><span class="tr-verdict-take">Judging new hands<span data-judged>${judgedText(hand.judged)}</span>…</span>${timedBar(hand.judged.done / hand.judged.of)}<small>Your plan is worked out again with each of ${Summary.BENCH_DEALT * EC.RARITIES.length} candidates the game could deal, a few seconds the first time today.</small></div><p class="tr-calc-sub">${note}</p>`;
        return;
      }
      const best = hand.best, name = `Candidate ${LETTERS[best.i]}`, { p } = best;
      let take, why;
      if (hand.take === 'hire') {
        document.getElementById(`tr-cand-${best.i}`).classList.add('best');
        const then = p.emp ? `, then swap them with ${esc(p.emp.name)} in ${esc(companyName(p.entry.company))}` : p.entry !== entry ? `, then ${p.full ? 'follow your plan\'s moves, which take' : 'move'} them to ${esc(companyName(p.entry.company))}` : '';
        take = `Hire ${name}${then}`;
        why = `Your plan gains ${signedPP(best.s)} PP with them${over}: better than the best of ${pct(hand.rank(best.s))} of new hands${bar == null ? '' : `, against ${pct(bar)} to clear the bar`}.`;
      } else if (hand.take === 'reroll') {
        take = 'Reroll (10 energy)';
        why = `${hand.ready.length > 1 ? 'None of these candidates clears' : `${name} doesn't clear`} the bar, a candidate better than the best of ${pct(bar)} of new hands. Reroll until one does: about ${plural(hand.n, 'reroll')}${overDays(hand.run.empty)} (${hand.n * 10} energy).`;
      } else {
        take = 'Leave the slot empty';
        why = 'Your plan has no use for any of these candidates, and a reroll is unlikely to find one it has by enough to pay for it.';
      }
      $verdict.innerHTML = `<div class="tr-verdict${hand.take === 'hire' ? '' : ' muted'}" data-benched><span class="tr-verdict-take">${take}</span><small>${why}</small></div>
        <p class="tr-calc-sub">${note} Each reroll is priced at what its 10 energy would earn otherwise (the next reroll's ${signedPP(nextPrice(hand.prices))} PP).</p>`;
    }

    $body.addEventListener('input', ev => {
      const t = ev.target;
      const i = +t.dataset.c, k = t.dataset.k, c = handOf(recruit.company)[i];
      c[k] = t.value;
      if (k === 'rarity' || k === 'gender' || k === 'trait') {
        // What the card offers changes: draw it again, keeping the focus.
        fitCand(c, k);
        saveRecruit();
        redraw();
        return;
      }
      if (k === 'expect') t.className = expectTone(t.value);
      if (CAND_STEPS[k]) { const $pts = document.getElementById(`tr-cand-pts-${i}`); if ($pts) $pts.innerHTML = pointsHtml(c); }
      saveRecruit(); renderResult();
    });
    // On a focused picker, its key (C, U, R, E, L; M, F; 5–9, 0) picks and
    // moves to the card's next field, so a card can be typed in without the
    // mouse. A pick may draw the card again, so the next field is found by
    // its id first.
    $body.addEventListener('keydown', ev => {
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
    $body.addEventListener('click', ev => {
      const t = ev.target.closest('button'); if (!t) return;
      if (t.dataset.rStep) {
        const [i, k, dir] = t.dataset.rStep.split(':');
        const c = handOf(recruit.company)[+i];
        c[k] = String(stepValue(k, c[k], +dir));
        const $in = document.getElementById(`tr-c${i}-${k}`);
        if ($in) $in.value = c[k];
        const $pts = document.getElementById(`tr-cand-pts-${i}`);
        if ($pts) $pts.innerHTML = pointsHtml(c);
        saveRecruit(); renderResult();
        return;
      }
      if (t.dataset.rToggle !== undefined || t.dataset.rAll !== undefined || t.dataset.rInto) {
        if (t.dataset.rToggle !== undefined) intoUi = { open: !intoUi.open, all: false };
        else if (t.dataset.rAll !== undefined) intoUi.all = true;
        else { recruit.company = t.dataset.rInto; intoUi = { open: false, all: false }; saveRecruit(); }
        render();
        // The focus stays on the header's toggle, or the list's next row.
        ($body.querySelector(t.dataset.rAll !== undefined ? '.tr-into-row:nth-of-type(6)' : '[data-r-toggle]') || $body.querySelector('[data-r-toggle]'))?.focus();
        return;
      }
      if (t.dataset.rUndo !== undefined) recruit.rerolls = Math.max(0, recruit.rerolls - 1);
      else if (t.dataset.rRerolled !== undefined) { recruit.rerolls++; delete recruit.hands[recruit.company]; }
      else if (t.dataset.rClear !== undefined) delete recruit.hands[recruit.company];
      else return;
      saveRecruit(); render();
      if (t.dataset.rClear === undefined) host.onRerolls();
      // Keep the focus on the button pressed (Undo goes with the count: then "I rerolled").
      const again = ['rRerolled', 'rClear', 'rUndo'].find(k => t.dataset[k] !== undefined);
      const attr = again.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
      ($body.querySelector(`[data-${attr}]`) || $body.querySelector('[data-r-rerolled]'))?.focus();
    });

    return { render, renderResult, placesLanded, judged, hirePrefs, prefsHtml, typicalHireHarm,
      get rerolls() { return recruit.rerolls; },
      syncDay,
      /** The form for another company's hand. */
      setCompany(id) { recruit.company = id; saveRecruit(); render(); },
      /** Keep verdicts landed: the form keeps what's typed, and only the
       * full-company view and the open company list, which name them, redraw. */
      refresh() {
        const entry = recruitEntry();
        if (intoUi.open || entry.employees.length >= headcountCap(entry.company)) render();
      },
      /** A plan landed: drawn again if it moves people or companies otherwise than the one shown. */
      planLanded() { if (actions.hireKey !== drawnFor) redraw(); },
      /** Whether the swaps into full companies have landed since they were last asked about. */
      swapsLanded() {
        if (!movesJob || movesJob.batch.status === 'pending' || movesJob.drawn) return false;
        return movesJob.drawn = true;
      },
      /** An account loaded: the form takes up its record. A hire since its
       * last load clears the hand they came from, so its typed cards go: their
       * company's, or, once they have moved on, the hand typed last. The day's
       * rerolls stay counted: their energy is spent. */
      loaded() {
        if (host.team.userId !== account) {
          account = host.team.userId;
          recruit = loadRecruit();
        }
        if (recruit.seen) {
          const was = new Set(recruit.seen);
          for (const x of host.team.companies) for (const emp of x.employees) {
            if (was.has(emp._id)) continue;
            const moved = Date.parse(emp.lastMovedAt) > Date.parse(emp.createdAt) + 6e4;
            delete recruit.hands[moved ? recruit.company : x.company._id];
          }
        }
        // With a company or an employee list missing, who works there is still
        // who did: they are no hires on the load that has them again.
        const here = host.team.companies.flatMap(x => x.employees.map(emp => emp._id));
        if (isWhole(host.team)) recruit.seen = here;
        else if (recruit.seen) recruit.seen = [...new Set([...recruit.seen, ...here])];
        saveRecruit();
      } };
  }

  return { create, fitCand, stepValue, pointsHtml };
})();
if (typeof module !== 'undefined') module.exports = EmployeeHireForm;
