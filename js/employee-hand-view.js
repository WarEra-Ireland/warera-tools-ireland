/*
 *  EMPLOYEE HAND VIEW  (no network, no DOM reads)
 *  A dealt hand of training cards on the Train tab, in words and drawn:
 *  what each card does, the card to take and what to know before taking it,
 *  what the values rest on while they are worked out, and the hand's cards
 *  with their figures.
 *
 *  Rows are EmployeeSummary's (handRows, withQuotes) and the pick its
 *  handPick. `on` says who the hand was dealt to:
 *    id, who        the employee's id and name
 *    team           the loaded team, companyName(company) its names
 *    place          the company (by id) the hand counts them in, when a plan
 *                   counted as done says so (countedAt's), else null
 *    coworker(id)   a coworker's name
 *    subject()      the employee as the rules read them, for Long shot's odds
 *    disabled       whether their company is
 *    horizon        the planner's horizon setting: days, or 'career'
 *  Texts are plain: whoever shows them escapes them. cards() gives HTML.
 */
const EmployeeHandView = (() => {
  const node = typeof module !== 'undefined' && typeof require === 'function';
  const EC = node ? require('./employee-core.js') : EmployeeCore;
  const Summary = node ? require('./employee-summary.js') : EmployeeSummary;
  const { num } = node ? require('./figures.js') : Figures;
  const { cardTitle, traitName, signedPP, RARITY_NAME, namesOf, countedText } = Summary;

  const STAT = { production: 'Production', responsibility: 'Happiness', luck: 'Luck' };
  const STAT_SHORT = { production: 'Prod', responsibility: 'Happiness', luck: 'Luck' };
  // The game shows Responsibility as the lasting happiness it gives (its
  // Personal morale), not as a stat: 3 happiness a point.
  const statGainText = (k, n) => k === 'responsibility' ? `+${Summary.respHappiness(n)} happiness` : `+${n} ${STAT[k] || k}`;

  // --- What a card does ---
  const longShotPct = subject => Math.round(100 * EC.longShotChance(subject));
  function effectText(c, on) {
    if (c.card === 'reroll') return 'new hand';
    if (c.card === 'drill') return statGainText(c.stat, c.delta);
    if (c.card === 'cram') return `${statGainText(c.stat, c.delta)}, −1 training potential`;
    if (c.card === 'doubleDown') return 'next hand is never Common';
    if (c.card === 'longShot') return `${statGainText(c.stat, c.delta)} on a ${longShotPct(on.subject())}% chance`;
    if (c.card === 'healthKick') return `−${c.delta} year of age`;
    if (c.card === 'retrain') return `${c.delta} points from ${STAT_SHORT[c.stat]} to ${STAT_SHORT[c.to]}`;
    if (c.card === 'cutCorners') return `${statGainText(c.stat, c.delta)} and ${c.code ? traitName(c.code) : 'a bad trait'}`;
    if (c.card === 'studyBuddy') return `${statGainText(c.stat, c.delta)}, also on ${on.coworker(c.coworker)}`;
    if (c.card === 'longContract') return `−${c.drop} pay multiplier, locked in for ${EC.CFG.cards.longContractDays} days`;
    if (c.card === 'negotiation') return `−${Math.round(c.drop * 100)}% wage expectation`;
    if (c.card === 'secondWind') return `+${c.gain} training potential`;
    if (c.card === 'habit' || c.card === 'rehab') return c.code ? traitName(c.code) : 'pick the trait';
    if (c.card === 'habitPair') return (c.codes || []).map(traitName).join(' + ') || 'pick the traits';
    if (c.card === 'mentoring') return c.code && c.to ? `${traitName(c.code)} → ${traitName(c.to)}` : 'moves a trait one step up its ladder';
    if (c.card === 'rehabAll') return 'removes every negative trait';
    return `a random trait, good or bad, and +${EC.CFG.wildCardStatGain} to a random stat`;
  }
  // A card as the verdict names it.
  const cardName = (c, on) => c.card === 'wildCard' ? 'Wild card' : `${cardTitle(c)} (${effectText(c, on)})`;

  // --- What a card's figure counts, or leaves out ---
  // Why Recruiter adds nothing for an employee: where they work, or
  // (`planned`) only in the plan around the card, which may move them and
  // counts no seat that opens after a fixed horizon. A seat counts where no
  // other Recruiter's scout goes to it already.
  function recruiterIdleText(on, { pair = false, planned = false } = {}) {
    const seat = when => `no seat opens in your companies ${when} that your other Recruiters don't scout already`;
    const why = planned ? seat(on.horizon && on.horizon !== 'career' ? `within the planner's horizon of ${on.horizon} days` : `before ${on.who} retires once the plan's moves are made`)
      : on.disabled ? 'the company is disabled' : seat(`before ${on.who} retires`);
    return pair ? `Recruiter adds nothing, because ${why}` : why[0].toUpperCase() + why.slice(1);
  }
  // The note under a card that gives Recruiter where it adds nothing, or ''.
  // A lone Recruiter card can be worth something after a move, or nothing
  // only in the plan around it.
  function recruiterNote(x, on) {
    const pair = x.c.card === 'habitPair';
    if (x.idle) return pair || x.value === 0 ? recruiterIdleText(on, { pair }) : '';
    return x.c.code === 'recruiter' && x.value === 0 ? recruiterIdleText(on, { planned: true }) : '';
  }
  // Why a careers' figure counts a plan of the card's own: the moves it
  // makes, less what they cost the rest of the team.
  function planTagText(x, counted) {
    const moves = (x.outcomes?.length > 1 ? x.outcomes : [x]).map(o => o.plan?.description).filter(d => d && !d.startsWith('stay'));
    const which = x.outcomes?.length > 1 ? `the moves the trait it gives calls for (${[...new Set(moves)].join(' / ')})` : `these moves: ${moves[0]}`;
    return `Taking this card changes the assignment plan. This figure plays the careers with ${which}, made ${counted ? 'once you follow the plan' : 'today'}, less what they cost the rest of your team. Without the moves it is worth less.`;
  }
  // The Long contract card's note when its value counts moving them to
  // company `to` (EmployeeSummary.contractMove's) first: { text, title }.
  function contractMoveNote(to, on) {
    const where = on.companyName(to), days = EC.CFG.cards.longContractDays;
    return { text: `Counts moving ${on.who} to ${where} first: a Long contract locks them in for ${days} days`,
      title: `This value counts ${on.who} working at ${where} from today. Move them before taking the card: once it's taken, they can't be moved or fired for ${days} days. The game lets you move an employee while their hand waits.` };
  }

  // --- The card to take ---
  // Why a hand is valued where its employee works now (`kept`, withQuotes'), or ''.
  const keptText = (hand, who) => hand.kept === 'plan' ? `The plan moves ${who} into a disabled company, so these count only while ${who} works.`
    : hand.kept === 'closed' ? `The plan disables ${who}'s company, so these count only while ${who} works. Pick the card first: the game doesn't let you pick one in a disabled company.`
    : hand.kept ? `These count ${who} staying ${hand.counted ? 'where the plan puts them' : 'where they work now'}.` : '';
  // The same with, for a hand valued with the plan done, what that counts.
  const basisText = (hand, who) => [countedText(hand.counted, who), keptText(hand, who)].filter(Boolean).join(' ');
  /**
   * The card to take (EmployeeSummary.handPick: each card's figure, the
   * careers' once they are in, `career()` the hand's), with `notes`: that
   * the hand counts the plan done, or the employee where they work now (basisText), when the
   * pick is a gamble against a sure card, what a pair's value leaves out, a
   * Long contract's move, and which cards were left out because they can't
   * be priced. { pick, best, notes }; best null while there is none.
   */
  function verdict(hand, career, on) {
    const pick = Summary.handPick(hand, career);
    const kept = pick.pending ? '' : basisText(hand, on.who);
    if (!pick.best) return { pick, best: null, notes: pick.none ? ['None of these cards can be priced. Pick by the traits.'] : kept && pick.figures ? [kept] : [] };
    const { best, next, gamble, unpriced } = pick;
    const notes = kept ? [kept] : [], name = x => cardName(x.c, on);
    // The outcomes are compared price to price: the careers give a card's average alone.
    if (gamble) notes.push(`${name(best)} has the highest average, but it's a gamble: by price, ${Math.round(100 * gamble.worse)}% of its outcomes are worth less than ${name(next)}.`);
    const names = [...new Set(unpriced.map(traitName))];
    if (names.length) notes.push(`Its outcomes include ${namesOf(names)}, which count as zero because this tool can't price their effects.`);
    for (const x of pick.leftOut) {
      const kept = x.c.codes.find(code => code !== x.leftOut), effect = EC.TRAIT[x.leftOut]?.when;
      notes.push(`${name(x)} counts only ${traitName(kept)}. ${traitName(x.leftOut)}${effect ? ` (${effect})` : ''} would add to that${x === best ? '' : ', so weigh it yourself if the cards are close'}.`);
    }
    if (best.c.card === 'longContract') {
      const to = Summary.contractMove(best, on.id, on.team, pick.figures.get(best), on.place), days = EC.CFG.cards.longContractDays;
      notes.push(to ? `Move ${on.who} to ${on.companyName(to)}, then take ${name(best)}: once it's taken they can't be moved or fired for ${days} days.`
        : `${name(best)} keeps them where they are: they can't be moved or fired for ${days} days.`);
    }
    // The careers ran and no card changed anything in them: they can't rank the hand.
    if (pick.unseen) notes.push(`The careers find that none of these cards changes anything for ${on.who} where ${hand.kept && !hand.counted ? 'they work now' : 'the plan puts them'}, so they can't rank them: the figures are prices.`);
    for (const x of pick.unpricedRows) {
      notes.push(`${name(x)} is left out. ${(x.note || 'This tool can\'t price it').replace(/\.$/, '')}. Weigh it yourself.`);
    }
    return { pick, best, notes };
  }

  /**
   * The line over the hand: what is still being worked out (`busy`), or
   * what the values rest on. { busy, text }. Card values come in two steps:
   * first with tools where they are now, then again once the assignment
   * plan has placed them. `pick`: the verdict's. Careers played in the
   * plan's arrangement count its moves and tools even where the pricer fell
   * back; the prices left, and careers played with no plan, don't.
   *   planning   the planner is searching; planned: it has finished
   *   tools      whether the plan hands out any tool
   *   careers    how many careers are being run for this hand now, or 0
   */
  function refineLine(hand, pick, { planning = false, planned = false, tools = false, careers = 0 } = {}) {
    const pending = hand.pricing?.status === 'pending';
    if (!pending && !planning) {
      if (careers) return { busy: true, text: `Running ${careers} careers… The pick may still change.` };
      const final = tools && (!hand.kept || hand.kept === 'price') ? 'Final values, with tools placed by the assignment plan.' : 'Final values.';
      const staying = hand.pricing?.status === 'done' ? [] : pick.figures ? Summary.stayingFigures(pick) : null;
      const where = hand.counted ? 'planned-company' : 'current-company';
      return { busy: false, text: !staying || staying.length === pick.figures.size ? `${where[0].toUpperCase()}${where.slice(1)} values.`
        : staying.length ? `${final} ${staying.map(x => cardTitle(x.c)).join(', ')}: ${where} value${staying.length === 1 ? '' : 's'}.` : final };
    }
    const wait = hand.provisional ? 'The pick may still change.' : 'Wait before you pick.';
    return { busy: true, text: pending && planning ? `Valuing the cards… ${wait}`
      : pending ? `${planned ? 'Step 2 of 2: valuing the cards with the planned tools' : 'Valuing the cards'}… ${wait}`
        : `Step 1 of 2: the assignment plan is placing tools; values may change after. ${wait}` };
  }

  // --- The hand, drawn ---
  // A card value as average profit per day over the employee's working days, or
  // null before market prices load.
  function perDayText(value, days, ppValue) {
    if (!(ppValue > 0) || !(days > 0)) return null;
    const v = value * ppValue / days;
    return `${v < 0 ? '−' : '+'}₿${num(Math.abs(v))}/day`;
  }
  // A card's figure (EmployeeSummary.handFigures) per day, or "about 0" for a
  // loss the careers can't tell from nothing.
  const figureText = (f, days, ppValue) => Summary.aboutNothing(f) ? 'about 0' : perDayText(f.value, days, ppValue);

  // Long shot's hit: the model deals the hit first and the miss after,
  // whatever each is worth (a hit can be worth less than a miss). Null for
  // another card or before the quotes are in.
  const longShotHit = x => x.c.card === 'longShot' ? x.outcomes[0] || null : null;

  const ARG_SHORT = { ...STAT_SHORT, match: 'its product' };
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

  /**
   * The hand as the game shows it, with each card's figure as a footer
   * (`pick`, the verdict's: the careers' figure once they are in, the price
   * until then, muted while they run). The bars share one scale, with a
   * tick at zero; the whisker is a careers figure's 95% sampling range. A
   * loss is red, or gray and "about 0" when that range reaches zero.
   *   rarity, ppValue   the hand's, and the market's value of a PP
   *   running           the hand waits for its first careers
   *   esc               escapes text for HTML
   *   icon(name, cls)   a game icon; face(x) the card's face, footer(x) what
   *                     the page adds under the figure, all HTML
   */
  function cards(hand, pick, on, { rarity, ppValue, running, esc, icon, face, footer }) {
    if (!hand.length) return '';
    const figures = pick.figures || new Map(), best = pick.best, closes = pick.closes || [];
    const ends = [0, ...[...figures.values()].flatMap(f => [f.value - (f.ci || 0), f.value + (f.ci || 0)])];
    const lo = Math.min(...ends), hi = Math.max(...ends);
    const at = v => hi > lo ? (v - lo) / (hi - lo) * 100 : 0;
    const pct = v => `${at(v).toFixed(2)}%`;
    return `<div class="tr-hand-view" style="--tier: var(--tr-${rarity})">${hand.map(x => {
      const f = figures.get(x) || null;
      const isBest = x === best, isClose = closes.includes(x);
      const daily = f ? figureText(f, hand.days, ppValue) : null;
      const nothing = !!f && Summary.aboutNothing(f), loss = !!f && f.value < 0 && !nothing;
      const leftOut = x.leftOut ? `${esc(traitName(x.leftOut))} not counted` : '';
      const idle = esc(recruiterNote(x, on));
      // A Long contract's move, where its figure counts it.
      const moveTo = f && (!f.careers || f.onPlan) ? Summary.contractMove(x, on.id, on.team, f.careers ? f : null, on.place) : null;
      const moveNote = moveTo && contractMoveNote(moveTo, on);
      const groups = x.c.card === 'wildCard' && x.spread?.length ? polarityGroups(x.spread) : rollGroups(x.outcomes);
      const rolled = (x.outcomes.length || x.spread?.length || 0) > 1;
      // A random card's odds; what each outcome is worth stays in the figure.
      const hit = longShotHit(x);
      const odds = hit ? `<div class="tr-split"><span class="tr-arg-${x.c.stat}" style="flex:${hit.p}">${Math.round(hit.p * 100)}%</span><span class="tr-arg-other" style="flex:${1 - hit.p}">miss</span></div>`
        : rolled && groups.length > 1 ? `<div class="tr-split">${groups.map(g =>
        `<span class="tr-arg-${g.arg}" style="flex:${g.p}" title="${esc(`${rollName(g.arg)}: ${Math.round(g.p * 100)}% chance`)}">${g.p >= 0.2 ? `${Math.round(g.p * 100)}%` : ''}</span>`).join('')}</div>
        ${x.c.card === 'wildCard' || groups.length > ROLLS_LISTED ? '' : `<div class="tr-gc-note">${groups.map(g => `${esc(rollName(g.arg))} ${Math.round(g.p * 100)}%`).join(' · ')}</div>`}` : '';
      const title = !f ? '' : f.careers
        ? `Average over ${num(pick.careers)} careers against taking nothing${f.ci == null ? '' : `; 95% sampling range ${signedPP(f.value - f.ci)} to ${signedPP(f.value + f.ci)} PP`}.`
        : `${x.detail ? `${x.detail} ` : ''}The price: today's change over the working days left. ${f.priceKept
          ? 'Reroll keeps it: each card of a new hand would be played with its own moves, which the careers can\'t do.'
          : f.unseen ? `The careers found that no card of this hand changes anything for ${on.who} where ${hand.kept && !hand.counted ? 'they work now' : 'the plan puts them'}, so the price stands.`
          : 'The careers\' figure replaces it once they are in.'}`;
      const range = !f ? '' : `<div class="tr-gc-range" aria-hidden="true"><i class="tr-gc-zero" style="left:${pct(0)}"></i>
        <i class="tr-gc-fill${loss ? ' neg' : ''}${nothing || running && !f.careers ? ' muted' : ''}" style="left:${pct(Math.min(0, f.value))};width:${(Math.abs(at(f.value) - at(0))).toFixed(2)}%"></i>
        ${f.ci ? `<i class="tr-gc-whisk" style="left:${pct(f.value - f.ci)};width:${(at(f.value + f.ci) - at(f.value - f.ci)).toFixed(2)}%"></i>` : ''}</div>`;
      return `<div class="tr-gc${isBest ? ' best' : isClose ? ' close' : ''}"${x.when ? ` title="${esc(x.when)}"` : ''}>
        ${isBest ? '<span class="tr-take">TAKE</span>' : isClose ? '<span class="tr-take tr-close" title="Within sampling error of the card to take. More careers can tell them apart.">CLOSE</span>' : ''}
        <div class="tr-gc-head" title="${RARITY_NAME[rarity]}">${icon(x.c.card, 'tr-gc-icon')}<span class="tr-gc-title">${esc(cardTitle(x.c))}</span></div>
        <div class="tr-gc-face">${face(x)}</div>
        <div class="tr-gc-value">
          ${!f ? `<div class="tr-gc-pp muted">not priced</div><div class="tr-gc-note">${esc(x.note || 'depends on the trait')}</div>`
            : `<div class="tr-gc-pp${loss ? ' neg' : nothing ? ' muted' : ''}${running && !f.careers ? ' pending' : ''}" title="${esc(title)}">${leftOut ? '<em>at least</em> ' : ''}<span class="tr-gc-num">${rolled && !nothing ? '≈ ' : ''}${daily || `${signedPP(f.value)} PP`}</span>${rolled && !nothing ? ' <em>avg</em>' : ''}${f.careers ? '' : ' <em>price</em>'}</div>
               ${daily ? `<div class="tr-gc-note">${signedPP(f.value)} PP</div>` : ''}
               ${range}${odds}
               ${leftOut ? `<div class="tr-gc-note">${leftOut}</div>` : ''}
               ${idle ? `<div class="tr-gc-note">${idle}</div>` : ''}
               ${f.newPlan ? `<div><span class="tr-gc-tag" title="${esc(`Taking this card changes the assignment plan, for what it does to coworkers' training or Luck or by moving ${on.who} into a disabled company, which the careers don't play. They play this card without that plan, so this figure leaves it out.`)}">new plan not counted</span></div>` : ''}
               ${f.onPlan && !moveTo ? `<div><span class="tr-gc-tag" title="${esc(planTagText(x, hand.counted))}">counts a new plan</span></div>` : ''}
               ${moveNote ? `<div class="tr-gc-note tr-warn" title="${esc(moveNote.title)}">${esc(moveNote.text)}</div>` : ''}
               ${footer(x)}`}
        </div>
        <button type="button" class="tr-took${isBest ? ' btn-primary' : ''}" data-took="${x.slot}">I took this</button>
      </div>`;
    }).join('')}</div>`;
  }

  return { STAT, STAT_SHORT, statGainText, longShotPct, effectText, basisText, verdict, refineLine, cards, figureText };
})();
if (typeof module !== 'undefined') module.exports = EmployeeHandView;
