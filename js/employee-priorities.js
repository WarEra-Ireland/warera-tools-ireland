/*
 *  EMPLOYEE PRIORITIES  (#training, the Planner's Train and Hire lists)
 *  One row per thing to do next, as EmployeeSummary ranks them: a waiting
 *  hand, a training, a recruit, a replacement or a firing, with what it is
 *  worth and the detail shown when it is opened.
 *
 *  create(host):
 *    actions         EmployeeSummary.create's
 *    market          as there; rows are made once it is loaded
 *    planRunning()   whether the planner is searching
 *    preview(id)     a dealt hand's prices and careers (EmployeeHandCareers)
 *    coworker(id)    a coworker's name
 *    ui              how the page shows things: esc, employeeLink,
 *                    companyLink, companyLinkHtml, argText, pricesNote,
 *                    openTool, facts, utcTime, capitalised, awayTag
 */
const EmployeePriorities = (() => {
  const node = typeof module !== 'undefined' && typeof require === 'function';
  const EC = node ? require('./employee-core.js') : EmployeeCore;
  const Summary = node ? require('./employee-summary.js') : EmployeeSummary;
  const { num } = node ? require('./figures.js') : Figures;
  const { effectText, basisText, perDayText } = node ? require('./employee-hand-view.js') : EmployeeHandView;
  const { RARITY_NAME, cardTitle, traitName, headcountCap, plural, signedPP, gainLabel, fireWhy, keepWhy, runText, countedText } = Summary;

  function create(host) {
    const { companyName, modelOf, handRows, withQuotes } = host.actions;
    const { esc, employeeLink, companyLink, companyLinkHtml, argText, pricesNote, openTool, facts, utcTime, capitalised, awayTag } = host.ui;

    // Use the very same quotes and career runs that opening Training cards
    // would pick up, without changing the employee selected on that tab.
    function handPreview(emp, hand) {
      if (hand.missing) return '<p class="tr-warn">Some cards could not be read. Reload the hand before choosing.</p>';
      if (!host.market.ppValue) return pricesNote();
      const preview = host.preview(emp._id);
      if (host.planRunning() || !preview || preview.batch.status === 'pending') return '<p>Valuing the hand…</p>';
      const { batch, career, pending } = preview;
      const model = modelOf(emp);
      const rows = withQuotes(handRows(emp, hand, { model }), batch);
      const pick = Summary.handPick(rows, () => career);
      const best = !pending && pick.best;
      const move = best && Summary.contractMove(best, emp._id, host.actions.planTeam(), pick.figures.get(best), host.actions.countedAt(emp._id));
      const figure = x => pick.figures?.get(x);
      return `<div class="trq-hand">${rows.map(x => `<div class="${x === best ? 'trq-best' : ''}">
          <small>${x === best ? '✓ Pick' : pick.closes?.includes(x) && !pending ? 'Close' : 'Card ' + (x.slot + 1)}</small>
          <strong>${esc(cardTitle(x.c))}</strong>
          <span>${esc(effectText(x.c, { coworker: host.coworker, subject: () => model.employee }))}</span>
          <b>${!figure(x) ? 'Not valued' : perDayText(figure(x).value, rows.days, host.market.ppValue)}</b></div>`).join('')}</div>
        <p>${pending ? 'Comparing careers…' : `Average over ${plural(rows.days, 'working day')} left.`}
          ${esc(basisText(rows, emp.name))}
          ${batch.status === 'fallback' && (pending || Summary.stayingFigures(pick).length) ? rows.counted ? 'With everyone where the plan puts them.' : 'Current company only.' : ''}
          ${move ? `Move to ${companyLink(move)} before taking Long contract.` : ''}
          ${pick.gamble ? 'The recommended card is a gamble.' : ''}</p>`;
    }

    function replacementComparison(r) {
      const { run, days, stay, gain, fresh, left } = r;
      const pp = host.market?.ppValue;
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
      const rank = chance => num((1 - chance) * 100, 2) + '%';
      const bar = (label, daily, note) => `<div>
        <div class="trq-cost"><b>${label}</b><b>${money(daily).replace(/^\+/, '')}/day</b></div>
        <div class="trq-track"><i style="width:${scale ? Math.max(0, daily) / scale * 100 : 0}%"></i></div>
        <small>${note}</small></div>`;
      const reason = stay < 0 ? r.emp.name + ' ' + fireWhy(r) + '.'
        : stay > 0 && !left ? r.emp.name + ' earns a profit but has no training left.'
        : 'The expected hire is worth more over the full career.';
      const wait = run.empty < 0.05 ? `under ${num(0.1)} day` : run.empty.toFixed(1) === '0.5' ? '~½ day' : `~${plural(+run.empty.toFixed(1), 'day')}`;
      return `<p>${esc(reason)} Finding a replacement could take about ${energy} energy.</p>
        <div class="trq-earnings">
          ${bar(esc(r.emp.name), current, `${plural(days, 'working day')} left · ${left ? plural(left, 'training') + ' left · ' : ''}Includes coworker effects`)}
          ${bar('Expected hire', hire, `About ${plural(Math.round(run.days), 'working day')} · Before recruitment costs`)}
        </div>
        <div class="trq-cost"><span>Extra earnings over comparable time</span><span>${gainLabel(extra)}</span></div>
        <div class="trq-cost"><span>Recruit${rerolls > 0 ? ' + ~' + plural(rerolls, 'reroll') : ''} <small>· ${energy} energy</small></span><span>${money(-run.energy)}</span></div>
        ${run.empty > 0 ? `<div class="trq-cost"><span>Empty slot <small>· ${wait}</small></span><span>${money(-vacancy)}</span></div>` : ''}
        <div class="trq-cost trq-net"><b>Estimated net gain</b><b class="trq-gain">${money(gain)}</b></div>
        <details><summary>${r.chance < 0.1 ? 'Why replace someone ranked so highly?' : 'How is the gain calculated?'}</summary>
          <p>${esc(r.emp.name)} beats the best candidate in ${rank(r.chance)} of fresh hands. The hiring threshold is ${rank(r.cleared)}. Even a small gap in rank can hide a large difference in earnings.</p>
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
      const lifetime = train && days > 0 && host.market.ppValue > 0 && Number.isFinite(value) ? value * host.market.ppValue : null;
      const gain = lifetime ?? (kind === 'replace' && host.market.ppValue ? keep.gain * host.market.ppValue : null);
      const amount = vacant ? `≈ ${signedPP(r.net)} PP` : hand ? RARITY_NAME[r.hand.rarity] : firing ? 'Leave vacant'
        : gain != null ? gainLabel(gain) : `≈ ${signedPP(value)} PP`;
      const detail = () => {
        const target = hire ? `data-go-company="${esc(c._id)}"` : `data-go-emp="${esc(emp._id)}"`;
        const traits = hand || train ? (emp.traits || []).map(t =>
          `<span class="tr-asg-tag">${t.revealed === false ? 'Hidden trait' : esc(traitName(t.code) + argText(t))}</span>`).join('') : '';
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
            : `${esc(runText(r.run))} to clear the hiring bar. ${amount} per 10 energy before moves.`;
          body = `<p>${r.staff} of ${r.cap} slots used${r.once ? ' ' + esc(host.actions.onceText(r.once)) : ''}${r.run.scout != null ? ' · Recruiter scout' : ''}</p>
            <p>${advice}</p>${openTool('hire', 'Compare candidates', target)}`;
        } else {
          const room = entry.employees.length < headcountCap(c);
          const counts = countedText(host.actions.countedNames(emp._id), emp.name);
          const comparison = !firing && replacementComparison(keep);
          body = `<p>Age ${emp.age}${keep.from ? ` · Can be fired from ${utcTime(keep.from)}` : ''}</p>
            ${comparison || '<p>' + esc(capitalised(keepWhy(keep))) + '</p>'}
            ${counts ? `<p>${esc(counts)}</p>` : ''}
            ${firing ? '<p>Leave the slot empty. A new hire here would lose money.</p>'
              : room ? '' : '<p>Check the planned moves before firing. Reload employees after firing to compare candidates.</p>'}
            ${openTool('keep', 'Keep or replace', target)}
            ${room && !firing ? openTool('hire', 'Compare candidates', `data-go-company="${esc(c._id)}"`) : ''}`;
        }
        return `<div class="trq-priority">${emp ? employeeLink(emp) + awayTag(emp) + ' · ' : ''}${companyLinkHtml(c)}${body}</div>`;
      };
      return {
        key: JSON.stringify([kind, vacant, c._id, emp?._id, emp?.lastTrainedAt, r.hand?.drawnAt, r.left, r.staff ?? entry.employees.length]),
        product: c.itemCode, companies: [c._id], title, subtitle: hire ? plural(r.cap - r.staff, 'open slot') : name,
        negative: vacant || lifetime < 0, kind: vacant ? 'net gain' : hand ? 'Hand waiting' : firing ? 'Fire' : amount.includes('PP') ? 'per 10 energy' : 'career gain',
        heading: train ? 'Train ' + emp.name : undefined,
        amount, detail, employeeId: emp?._id, careerGain: lifetime != null ? gainLabel(lifetime, 3) : gain != null ? amount : null,
      };
    }

    return { row: priorityRow };
  }

  return { create };
})();
if (typeof module !== 'undefined') module.exports = EmployeePriorities;
