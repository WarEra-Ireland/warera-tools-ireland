/*
 *  EMPLOYEE PROFILE  (#training, an employee opened from the Employees list)
 *  Who someone is as pictures: what they make and cost, a mark for each point
 *  of a stat, their happiness, trainings and career, where they work and what
 *  the plan changes, their traits and the cards they took.
 *
 *  statPoints(emp, stat)        a stat as { hired, trained, traits, lost, total }
 *  earnings(emp, product)       { made, wage } a day at today's prices, or null
 *  historyCard(entry)           a training history entry as the card it was
 *  trainingPips(used, most, next)   a mark per training; `next` rings the one at hand
 *  careerLine(emp, days)        from 18 to retirement, with their age on it
 *  create(ui)                   how the page shows things: esc, gameIcon,
 *                               traitBadge, cardHero, productIcon, productName,
 *                               companyLink, companyTags, toolSlot, argText,
 *                               traitText, happinessCause, pickText
 *    .sheet(emp, { days, money, wage })
 *    .assignment(emp, now, plan)    `now` and `plan` (null: no change) are
 *                                   { company, product, from, tool }: `from`
 *                                   the product it switches from, `tool` as
 *                                   toolSlot takes it
 *    .traits(emp)
 *    .history(emp)
 */
const EmployeeProfile = (() => {
  const node = typeof module !== 'undefined' && typeof require === 'function';
  const Summary = node ? require('./employee-summary.js') : EmployeeSummary;
  const F = node ? require('./figures.js') : Figures;
  const { num } = F;
  const { cardTitle, traitName, mayQuit, plural, RARITY_NAME } = Summary;
  const money = (v, digits = 2) => '₿' + num(v, digits);
  const short = v => num(v, Number.isInteger(v) ? 0 : 1);

  function statPoints(emp, stat) {
    const b = emp.breakdown?.[stat];
    if (!b) { const hired = emp.base?.[stat]; return hired == null ? null : { hired, trained: 0, traits: 0, lost: 0, total: hired }; }
    // Percentages (a tool, a specialization) change the output, not the points.
    const points = (b.contributions || []).filter(c => !c.percent).map(c => c.delta);
    const sum = list => list.reduce((a, v) => a + v, 0);
    const own = (b.base || 0) + (b.trained || 0), lost = -sum(points.filter(v => v < 0));
    // What a bad trait takes comes off the other traits' points first, then off their own.
    const traits = Math.max(0, sum(points.filter(v => v > 0)) - lost), off = Math.max(0, own - (b.total - traits));
    const trained = Math.max(0, (b.trained || 0) - off), hired = Math.max(0, b.total - traits - trained);
    return { hired, trained, traits, lost: off, total: b.total };
  }

  function earnings(emp, product) {
    if (!product || !emp.estimate) return null;
    return { made: 24 * emp.estimate.production * product.perPP, wage: 24 * emp.estimate.wage };
  }

  function historyCard(h) {
    const o = h.outcome || {};
    const gained = (o.gained || []).map(g => g.code);
    if (h.card === 'habit' && h.traitTo2) return { card: 'habitPair', codes: [h.traitTo, h.traitTo2] };
    // A Wild card is told by the trait it turned out to be.
    if (h.card === 'wildCard' && gained[0]) return { card: 'habit', code: gained[0] };
    return { card: h.card, stat: h.stat ?? o.moved?.from, to: h.card === 'mentoring' ? h.traitTo ?? gained[0] : o.moved?.to,
      code: h.card === 'habit' ? h.traitTo ?? gained[0] : h.trait, delta: h.delta };
  }

  function trainingPips(used, most, next = false) {
    const pips = Array.from({ length: most }, (_, i) => `<i class="${i < used ? '' : i === used && next ? 'is-on is-next' : 'is-on'}"></i>`).join('');
    return `<div class="trq-pips" role="img" aria-label="${used} of ${most} trainings used">${pips}</div>`;
  }

  // The youngest in the game are 18; the game's days left say when they
  // retire, which can be later than its usual age.
  function careerLine(emp, days) {
    const from = Math.min(18, emp.age), to = emp.age + days, at = to > from ? 100 * (emp.age - from) / (to - from) : 100;
    return `<div class="trq-life" role="img" aria-label="Age ${emp.age}, retires at ${num(to, 0)}" style="--at:${at.toFixed(1)}%">
      <i></i><small class="trq-age">${emp.age}</small>${at < 88 ? `<small class="trq-end">${num(to, 0)}</small>` : ''}</div>`;
  }

  function create(ui) {
    const { esc, gameIcon, traitBadge, cardHero, productIcon, productName, companyLink, companyTags, toolSlot, argText, traitText, happinessCause, pickText } = ui;

    const wageText = (day, hourly) => `<span>Wage <b>${money(day)}</b>${hourly == null ? '' : ` <small>${money(hourly, 3)}/h</small>`}</span>`;

    // What they make a day, split into the wage and what is left of it. Paid
    // more than they make: the part of the wage nothing covers.
    function moneyBar({ made, wage }, hourly) {
      const most = Math.max(made, wage), loss = made < wage, share = v => `${(100 * v / most).toFixed(1)}%`;
      if (!(most > 0)) return '';
      // Each figure stands at the end of the bar it reaches.
      const paid = wageText(wage, hourly), makes = `<span>Makes <b>${money(made)}</b></span>`;
      return `<div class="trp-money${loss ? ' is-loss' : ''}">
        <div class="trp-split" role="img" aria-label="Makes ${money(made)} a day, wage ${money(wage)}"><i style="width:${share(Math.min(made, wage))}"></i><i style="width:${share(Math.abs(made - wage))}"></i></div>
        <div class="trp-legend">${loss ? makes + paid : paid + makes}</div></div>`;
    }

    const STATS = [['production', 'Production', 'production'], ['luck', 'Luck', 'luck'], ['responsibility', 'Morale', 'morale']];
    const KINDS = [['hired', 'Hired'], ['trained', 'Trained'], ['traits', 'Traits'], ['lost', 'Lost to traits']];
    const row = (icon, label, graphic, value, cls = '') =>
      `<div class="trp-row${cls ? ' ' + cls : ''}">${gameIcon(icon)}<span>${label}</span><div>${graphic}</div><b>${value}</b></div>`;

    function happiness(emp) {
      const hb = emp.happinessBreakdown;
      if (typeof hb?.value !== 'number') return '';
      const v = Math.max(0, Math.min(100, hb.value)), out = Math.round(hb.value - 50), quits = mayQuit(emp);
      const why = (hb.contributions || []).map(c => `${happinessCause(c)} ${c.delta > 0 ? '+' : '−'}${short(Math.abs(c.delta))}`);
      const effect = `${out < 0 ? '−' : '+'}${num(Math.abs(out))}%`;
      return row('responsibility', 'Happiness', `<div class="trp-gauge${v < 50 ? ' is-low' : ''}" role="img" aria-label="Happiness ${short(hb.value)} of 100, ${effect} output"
          title="${esc([`${effect} output`, ...why].join('\n'))}"><i style="left:${Math.min(v, 50).toFixed(1)}%;width:${Math.abs(v - 50).toFixed(1)}%"></i><small style="--at:${v.toFixed(1)}%">${effect} output</small></div>`, short(hb.value), 'is-happy')
        + (quits ? '<p class="trp-quit tr-warn">Unhappy enough to quit</p>' : '');
    }

    function sheet(emp, { days, money: made, wage }) {
      const stats = STATS.map(([key, label, icon]) => ({ key, label, icon, points: statPoints(emp, key) })).filter(s => s.points);
      const marks = p => KINDS.flatMap(([kind]) => Array.from({ length: Math.round(p[kind]) }, () => `<i class="is-${kind}"></i>`)).join('');
      const kinds = KINDS.filter(([kind]) => stats.some(s => s.points[kind] > 0));
      const used = emp.potential || 0, most = Math.max(used, emp.potentialMax || 0);
      return `<div class="trp-sheet">
        ${(made && moneyBar(made, wage)) || (wage == null ? '' : `<div class="trp-money"><div class="trp-legend">${wageText(24 * wage, wage)}</div></div>`)}
        <div class="trp-rows">
          ${stats.map(({ key, label, icon, points: p }) => {
            const parts = KINDS.filter(([kind]) => p[kind]).map(([kind, name]) => `${name} ${num(p[kind])}`).join(', ');
            return row(icon, label, `<div class="trp-points" role="img" aria-label="${label} ${num(p.total)}: ${parts}" title="${parts}">${marks(p)}</div>`, num(p.total), `tr-stat-${key}`);
          }).join('')}
          ${kinds.length > 1 ? `<div class="trp-key" aria-hidden="true">${kinds.map(([kind, name]) => `<span><i class="is-${kind}"></i>${name}</span>`).join('')}</div>` : ''}
          ${happiness(emp)}
          ${most ? row('potential', 'Trainings', trainingPips(used, most), `${num(most - used)} <small>left</small>`) : ''}
          ${days > 0 ? row('career', 'Career', careerLine(emp, days), `${num(days)} <small>${days === 1 ? 'day' : 'days'}</small>`, 'is-career') : ''}
        </div></div>`;
    }

    // Where they work, over where the plan puts them: company under company, tool under tool.
    function assignment(emp, now, plan) {
      const stop = (at, cls, label) => `<div class="trp-stop ${cls}">${plan ? `<small class="trp-when">${label}</small>` : ''}
        <span class="trp-product">${at.from ? `<span class="trp-from">${productIcon(at.from)}</span>${gameIcon('arrow')}` : ''}${productIcon(at.product)}</span>
        <div><strong>${companyLink(at.company)}</strong> ${companyTags(at.company)}<small>${at.from ? `${esc(productName(at.from))} → ` : ''}${esc(productName(at.product))}</small></div>
        ${toolSlot(emp, at.tool)}</div>`;
      return `<div class="trp-path">${stop(now, '', 'Now')}${plan ? stop(plan, 'is-plan', 'Plan') : ''}</div>`;
    }

    function traits(emp) {
      const list = (emp.traits || []).map(t => t.revealed === false
        ? `<li>${traitBadge(null, 34, 'Hidden trait')}<div><strong>Hidden trait</strong><small>Training reveals it</small></div></li>`
        : `<li>${traitBadge(t.code, 34)}<div><strong>${esc(traitName(t.code) + argText(t))}</strong><small>${esc(traitText(t.code))}</small></div></li>`);
      return list.length ? `<ul class="trp-traits">${list.join('')}</ul>` : '<p class="tr-muted">None</p>';
    }

    // The cards they took, newest first, each with its picture on its rarity's ground.
    function history(emp) {
      const taken = (emp.trainingHistory || []).filter(h => h.pickedAt).sort((a, b) => b.pickedAt.localeCompare(a.pickedAt));
      const items = taken.map(h => {
        const [title, ...did] = pickText(h).split(': ');
        return `<li style="--tier:var(--tr-${esc(h.rarity || 'common')})"><span class="trp-card" title="${RARITY_NAME[h.rarity] || ''}" aria-hidden="true">${cardHero(historyCard(h))}</span>
          <div><strong>${esc(title)}</strong><small>${esc(did.join(': '))}</small></div><time datetime="${esc(h.pickedAt)}">${F.day(h.pickedAt, { timeZone: 'UTC' })}</time></li>`;
      });
      return `<details class="trp-history"><summary>Training history <small>${plural(taken.length, 'card')}</small></summary>
        ${items.length ? `<ol>${items.join('')}</ol>` : '<p class="tr-muted">No training recorded.</p>'}</details>`;
    }
    return { sheet, assignment, traits, history };
  }
  return { statPoints, earnings, historyCard, trainingPips, careerLine, create };
})();
if (typeof module !== 'undefined') module.exports = EmployeeProfile;
