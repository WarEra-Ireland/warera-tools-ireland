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
 *                    companyLink, argText, pricesNote, openTool,
 *                    capitalised, awayTag, productIcon, traitBadge,
 *                    gameIcon, cardHero, companyTile
 */
const EmployeePriorities = (() => {
  const node = typeof module !== 'undefined' && typeof require === 'function';
  const EC = node ? require('./employee-core.js') : EmployeeCore;
  const Summary = node ? require('./employee-summary.js') : EmployeeSummary;
  const { num } = node ? require('./figures.js') : Figures;
  const { trainingPips, careerLine } = node ? require('./employee-profile.js') : EmployeeProfile;
  const { effectText, basisText, figureText } = node ? require('./employee-hand-view.js') : EmployeeHandView;
  const { RARITY_NAME, cardTitle, traitName, headcountCap, plural, signedPP, gainLabel, fireWhy, keepWhy, runText } = Summary;

  // Hands drawn at most, a Recruit's among them: four lines on a phone.
  const HANDS_DRAWN = 20;

  function create(host) {
    const { companyName, modelOf, handRows, withQuotes } = host.actions;
    const { esc, employeeLink, companyLink, argText, pricesNote, openTool, capitalised, awayTag, productIcon, traitBadge, gameIcon, cardHero, companyTile } = host.ui;

    // Their traits, trainings used and left (`next`: the one at hand stands out), and how far through their working life they are.
    function profile(emp, days, next) {
      const traits = (emp.traits || []).map(t => {
        const hidden = t.revealed === false;
        return `<span class="trq-trait">${traitBadge(hidden ? null : t.code, 22, 'Hidden trait')}${hidden ? 'Hidden trait' : esc(traitName(t.code) + argText(t))}</span>`;
      }).join('');
      const used = emp.potential || 0, most = Math.max(used, emp.potentialMax || 0), left = most - used;
      return `${traits ? `<div class="trq-traits">${traits}</div>` : ''}
        <div class="trq-vitals">
          ${gameIcon('potential')}<span>Trainings</span>${trainingPips(used, most, next)}<b>${num(left)} <small>left</small></b>
          ${days > 0 ? `${gameIcon('career')}<span>Career</span>${careerLine(emp, days)}<b>${num(days)} <small>${days === 1 ? 'day' : 'days'}</small></b>` : ''}
        </div>`;
    }

    // The hand a training would deal: how likely each rarity is, and what its best card adds.
    function nextHand(r, link) {
      const pp = host.market.ppValue, rarities = r.outlook?.rarities || [];
      // A rarity with too few cards for this employee to make a hand isn't dealt: its place stays empty.
      const cards = !rarities.length ? '' : EC.RARITIES.map(rarity => {
        const { p, value } = rarities.find(r => r.rarity === rarity) || {};
        if (!(p > 0)) return `<li class="is-none" title="No hand of this rarity can be dealt to them now."><small>${RARITY_NAME[rarity]}</small><span class="trq-back"><b>${num(0)}%</b></span><strong>—</strong></li>`;
        const chance = p < 0.01 ? `<${num(1)}%` : num(100 * p, 0) + '%', worth = pp > 0 ? gainLabel(value * pp) : `${signedPP(value)} PP`;
        return `<li style="--tier:var(--tr-${rarity});--p:${(100 * p).toFixed(1)}%" title="${chance.replace('<', '&lt;')} chance of a hand of this rarity. Its best card adds ${worth} on average.">
          <small>${RARITY_NAME[rarity]}</small><span class="trq-back"><b>${chance.replace('<', '&lt;')}</b></span><strong${value < 0 ? ' class="trq-negative"' : ''}>${worth}</strong></li>`;
      }).join('');
      return `<section class="trq-next"><div class="trq-next-head"><h4>Next hand</h4><span class="trq-fee" title="A training costs 10 energy">${gameIcon('energy')}10<span class="trq-sr"> energy</span></span>${link}</div>
        ${cards ? `<ol class="trq-odds">${cards}</ol><small class="trq-key">Chance of each rarity and the career gain it brings${r.pricing === 'fallback' ? ', in the current company only' : ''}</small>`
          : '<small class="trq-key">Not dealt yet</small>'}</section>`;
    }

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
      const most = Math.max(0, ...rows.map(x => Math.abs(figure(x)?.value) || 0));
      const bar = x => figure(x) && most ? `<i class="trq-worth${figure(x).value < 0 ? ' is-loss' : ''}" style="--p:${(100 * Math.abs(figure(x).value) / most).toFixed(1)}%"></i>` : '<i class="trq-worth"></i>';
      return `<div class="trq-hand" style="--tier:var(--tr-${hand.rarity})">${rows.map(x => `<div class="${x === best ? 'trq-best' : ''}">
          <small>${x === best ? '✓ Pick' : pick.closes?.includes(x) && !pending ? 'Close' : 'Card ' + (x.slot + 1)}</small>
          <div class="trq-hero" aria-hidden="true">${cardHero(x.c)}</div>
          <strong>${esc(cardTitle(x.c))}</strong>
          <span>${esc(effectText(x.c, { coworker: host.coworker, subject: () => model.employee }))}</span>
          ${bar(x)}<b>${!figure(x) ? 'Not valued' : figureText(figure(x), rows.days, host.market.ppValue)}</b></div>`).join('')}</div>
        <p>${pending ? 'Comparing careers…' : `Average over ${plural(rows.days, 'working day')} left.`}
          ${esc(basisText(rows, emp.name))}
          ${batch.status === 'fallback' && (pending || Summary.stayingFigures(pick).length) ? rows.counted ? 'With everyone where the plan puts them.' : 'Current company only.' : ''}
          ${move ? `Move to ${companyLink(move)} before taking Long contract.` : ''}
          ${pick.gamble ? 'The recommended card is a gamble.' : ''}</p>`;
    }

    // People's earnings a day as bars from one zero, losses to its left, with what is behind each figure under it.
    function dailyBars(rows, pp) {
      const low = Math.min(0, ...rows.map(r => r.daily)), scale = Math.max(0, ...rows.map(r => r.daily)) - low || 1;
      const share = v => (100 * v / scale).toFixed(2) + '%';
      return rows.map(({ label, daily, facts = '', cls = '' }) => `<div class="trq-side${cls ? ' ' + cls : ''}${daily < 0 ? ' is-loss' : ''}">
          <strong>${label}</strong><b>${daily < 0 ? '−' : ''}₿${num(Math.abs(daily * pp), 2)}<small>/day</small></b>
          <div class="trq-track"><i style="left:${share(Math.min(0, daily) - low)};width:${share(Math.abs(daily))}"></i>${low < 0 ? `<s style="left:${share(-low)}"></s>` : ''}</div>
          ${facts ? `<div class="trq-side-facts">${facts}</div>` : ''}</div>`).join('');
    }
    const fact = (icon, text, cls = '') => `<span${cls ? ` class="${cls}"` : ''}>${gameIcon(icon)}${text}</span>`;

    // Someone to replace or fire: what they earn, and what speaks against them.
    const leaver = r => ({ label: esc(r.emp.name), daily: r.stay / r.days, facts: fact('career', `${plural(r.days, 'day')} left`)
      + fact('potential', r.left ? `${plural(r.left, 'training')} left` : 'No training left', r.left ? '' : 'is-against')
      + (r.stay < 0 ? `<span class="is-cost">${esc(capitalised(fireWhy(r)))}</span>` : '') });

    // How the gain adds up: each amount starts where the one before it ends.
    function gainSteps(rows) {
      let at = 0;
      const spans = rows.map(({ value, net }) => { const from = net ? 0 : at; at = from + value; return [Math.min(from, at), Math.max(from, at)]; });
      const low = Math.min(0, ...spans.map(x => x[0])), scale = Math.max(0, ...spans.map(x => x[1])) - low || 1;
      const share = v => (100 * v / scale).toFixed(2) + '%';
      return `<div class="trq-versus trq-sum">${rows.map(({ label, value, net, title }, i) => `<div class="${net ? 'is-net' : ''}${value < 0 ? ' is-less' : ''}"${title ? ` title="${esc(title)}"` : ''}>
          <span>${label}</span><div class="trq-track"><i style="left:${share(spans[i][0] - low)};width:${share(spans[i][1] - spans[i][0])}"></i></div><b>${gainLabel(value)}</b></div>`).join('')}</div>`;
    }

    // Keeping them beside the hire who would take their place, then what the change adds after its costs.
    function replacementPicture(r) {
      const { run, days, stay, gain, fresh } = r, pp = host.market?.ppValue;
      if (!(pp > 0 && days > 0 && run.days > 0) || !Number.isFinite(run.hands)) return '';
      const vacancy = Math.max(0, fresh.rate) * run.empty;
      // Add the displayed costs back in cents so the breakdown sums to the quoted gain.
      const cents = n => Math.round(n * pp * 100), empty = cents(vacancy) / 100;
      const extra = (cents(gain) + cents(run.energy) + cents(vacancy)) / 100;
      const wait = run.empty < 0.05 ? `&lt;${num(0.1)} day` : run.empty.toFixed(1) === '0.5' ? '~½ day' : `~${plural(+run.empty.toFixed(1), 'day')}`;
      const place = chance => num((1 - chance) * 100, 2) + '%';
      return `<div class="trq-run">
          ${dailyBars([leaver(r), { label: 'New hire', daily: run.gross / run.days, facts: fact('career', `~${plural(Math.round(run.days), 'day')}`), cls: 'is-hire' }], pp)}
          <small class="trq-key">Average a day until they retire, with their effect on coworkers</small>
          ${gainSteps([{ label: 'Extra earnings', value: extra, title: 'Over comparable time' },
            { label: 'Energy elsewhere', value: -run.energy * pp, title: `What ${num(Math.round(run.hands) * 10)} energy would earn elsewhere` },
            ...(empty > 0 ? [{ label: `Empty slot <small>${wait}</small>`, value: -empty }] : []),
            { label: 'Net gain', value: gain * pp, net: true }])}
        </div>
        <details><summary>${r.chance < 0.1 ? 'Why replace someone ranked so highly?' : 'How is the gain calculated?'}</summary>
          <div class="trq-rank">
            <div class="tr-meter" aria-hidden="true" style="--bar:${((1 - r.cleared) * 100).toFixed(2)}%"><b></b><i style="left:${((1 - r.chance) * 100).toFixed(2)}%"></i></div>
            <div class="tr-meter-cap"><span>${esc(r.emp.name)} beats the best of ${place(r.chance)} of new hands</span><span>Hiring bar ${place(r.cleared)}</span></div></div>
          ${r.chance < 0.1 ? '<p>Even a small gap in rank can hide a large difference in earnings.</p>' : ''}
          <p>The estimate assumes you reroll until a candidate clears the hiring bar. It accounts for what the slot could earn after retirement and what the energy could earn elsewhere. The search may take longer.</p>
        </details>`;
    }

    // Someone whose slot is worth most empty: they lose money, and so would a new hire once found.
    function firingPicture(r) {
      const { run, days } = r, pp = host.market?.ppValue;
      if (!(pp > 0 && days > 0)) return '';
      const found = run.days > 0 && Number.isFinite(run.hands);
      return `<div class="trq-run">${dailyBars([leaver(r),
        ...(found ? [{ label: 'New hire', daily: (run.gross - run.energy) / run.days, facts: fact('energy', `After ~${num(Math.round(run.hands) * 10)} energy`) }] : []),
        { label: 'Empty slot', daily: 0, cls: 'is-hire' }], pp)}
        <small class="trq-key">Average a day until they retire, with their effect on coworkers${found ? '' : '. No hand clears the hiring bar.'}</small></div>`;
    }

    // What the plan does first, where the figures count it or it changes who works here.
    function planStep(emp, entry) {
      const counted = host.actions.countedNames(emp._id), planned = host.actions.plannedStaff(entry);
      const out = entry.employees.filter(e => !planned.includes(e)), come = planned.filter(e => !entry.employees.includes(e));
      const list = [...(counted?.enabled || []).map(name => `Enable ${esc(name)}`), ...(counted?.disabled || []).map(name => `Disable ${esc(name)}`),
        ...out.map(e => `${employeeLink(e)} moves out`), ...come.map(e => `${employeeLink(e)} moves in`)];
      return list.length ? { icon: 'arrow', title: 'Follow the plan', side: openTool('assignments', 'See the plan'), body: `<div class="trq-side-facts">${list.map(x => `<span>${x}</span>`).join('')}</div>` } : null;
    }

    // What to do in the game, in order.
    const inOrder = list => `<ol class="trq-run trq-steps">${list.filter(Boolean).map(({ icon, title, side = '', body = '' }) =>
      `<li><div class="trq-run-head"><span>${gameIcon(icon)}${title}</span>${side}</div>${body}</li>`).join('')}</ol>`;

    function leavingSteps(r, firing, room) {
      const { emp, entry, run } = r;
      const fire = { icon: 'dismiss', title: `Fire ${esc(emp.name)}`,
        body: firing || room ? '' : '<button type="button" class="tr-link" data-reload>Reload once fired</button>' };
      if (firing) return inOrder([planStep(emp, entry), fire, { icon: 'slot', title: 'Leave the slot open' }]);
      const hands = Number.isFinite(run.hands);
      return inOrder([planStep(emp, entry), fire,
        { icon: 'recruit', title: Math.round(run.hands) > 1 ? 'Recruit and reroll' : 'Recruit', side: hands ? `<strong>${gameIcon('energy')}~${num(Math.max(1, Math.round(run.hands)) * 10)} energy</strong>` : '', body: hands ? handsPicture(run) : '' },
        { icon: 'hired', title: 'Hire who clears the bar', side: '<small>Free</small>' }]);
    }

    // A Recruit and its rerolls as the hands they deal, three candidates each,
    // the last holding the one who clears the bar. More than HANDS_DRAWN are counted.
    function handsPicture(run) {
      const hands = Math.max(1, Math.round(run.hands)), rerolls = hands - 1, days = Math.round(run.empty || 0);
      const deal = last => `<i class="trq-deal${last ? ' is-hit' : ''}"><b></b><b></b><b></b></i>`;
      const more = hands - HANDS_DRAWN, drawn = more > 0 ? HANDS_DRAWN - 1 : rerolls;
      const group = (cls, pictures, caption) => `<div class="${cls}"><div>${pictures}</div><small>${caption}</small></div>`;
      return `<div class="trq-hands" role="img" aria-label="${esc(runText(run))}">
          ${group('is-recruit', deal(!rerolls), run.scout != null ? `${traitBadge('recruiter', 18)} Scout` : `${gameIcon('recruit')} Recruit`)}
          ${rerolls ? group('is-rerolls', Array.from({ length: drawn }, (_, i) => (more > 0 && i === drawn - 1 ? `<em>+${num(more)}</em>` : '') + deal(i === drawn - 1)).join(''),
            `${gameIcon('reroll')} ~${plural(rerolls, 'reroll')}${days > 0 ? ` · ~${plural(days + 1, 'day')}` : ''}`) : ''}</div>`;
    }

    const handsDealt = run => `<div class="trq-run-head"><span>To clear the hiring bar</span><strong>${gameIcon('energy')}~${num(Math.max(1, Math.round(run.hands)) * 10)} energy</strong></div>${handsPicture(run)}`;

    // What a hire is worth beside what the energy to find them would earn elsewhere.
    function hireAgainstEnergy(r) {
      const worth = r.total, elsewhere = r.run.energy;
      if (!Number.isFinite(worth) || !Number.isFinite(elsewhere)) return '';
      const scale = Math.max(worth, elsewhere, 0);
      const bar = (label, pp, cls = '') => `<div class="${cls}"><span>${label}</span><div class="trq-track"><i style="width:${scale ? Math.max(0, pp) / scale * 100 : 0}%"></i></div><b>${signedPP(pp)} PP</b></div>`;
      return `<div class="trq-versus${worth > elsewhere ? '' : ' is-loss'}">${bar('New hire', worth, 'is-hire')}${bar('Energy elsewhere', elsewhere)}</div>`;
    }

    function recruitPicture(r, vacant) {
      const once = host.actions.onceText(r.once), found = Number.isFinite(r.run.hands);
      return `${once ? `<p class="trq-once">Slot opens ${esc(once)}</p>` : ''}
        <div class="trq-run">${vacant ? `<div class="trq-run-head"><span>Leave the slot open</span>${found ? `<strong>${gameIcon('energy')}~${num(Math.round(r.run.hands) * 10)} energy</strong>` : ''}</div>` : handsDealt(r.run)}
          ${found ? hireAgainstEnergy(r) : '<p>No hand clears the hiring bar.</p>'}</div>`;
    }

    function priorityRow(r) {
      const { entry, emp, kind, value, keep } = r;
      const c = entry.company, hand = kind === 'hand', train = kind === 'train', hire = kind === 'hire';
      const firing = kind === 'fire', leaving = firing || kind === 'replace', vacant = hire && !(r.net > 0);
      const name = companyName(c);
      const title = vacant ? 'Leave vacant in ' + name : hire ? 'Recruit in ' + name : hand || train ? emp.name : (firing ? 'Fire ' : 'Replace ') + emp.name;
      const days = train ? EC.workingDays(emp) : 0;
      const lifetime = train && days > 0 && host.market.ppValue > 0 && Number.isFinite(value) ? value * host.market.ppValue : null;
      const gain = lifetime ?? (kind === 'replace' && host.market.ppValue ? keep.gain * host.market.ppValue : null);
      const amount = vacant ? `≈ ${signedPP(r.net)} PP` : hand ? RARITY_NAME[r.hand.rarity] : firing ? 'Leave vacant'
        : gain != null ? gainLabel(gain) : `≈ ${signedPP(value)} PP`;
      const detail = () => {
        const target = hire ? `data-go-company="${esc(c._id)}"` : `data-go-emp="${esc(emp._id)}"`;
        let body;
        if (hand) {
          body = `${profile(emp, EC.workingDays(emp))}<section class="trq-next" style="--tier:var(--tr-${r.hand.rarity})"><div class="trq-next-head"><h4 class="tr-tier">${amount} hand</h4>${openTool('train', 'Compare and record pick', target)}</div>${handPreview(emp, r.hand)}</section>`;
        } else if (train) {
          body = `${profile(emp, days, true)}${lifetime == null ? `<p>${amount}</p>` : ''}${nextHand(r, openTool('train', 'Training cards', target))}`;
        } else if (hire) {
          body = `${recruitPicture(r, vacant)}<div class="trq-cta">${openTool('hire', 'Compare candidates', target)}</div>`;
        } else {
          const room = entry.employees.length < headcountCap(c);
          body = `${(firing ? firingPicture(keep) : replacementPicture(keep)) || `<p>${esc(capitalised(keepWhy(keep)))}</p>`}
            ${leavingSteps(keep, firing, room)}
            <div class="trq-cta">${openTool('keep', 'Keep or replace', target)}${room && !firing ? openTool('hire', 'Compare candidates', `data-go-company="${esc(c._id)}"`) : ''}</div>`;
        }
        // Who it is stands in the heading.
        if (hand || train) return `<div class="trq-priority"><div class="trq-place">${productIcon(c.itemCode)} ${companyLink(c)}</div>${body}</div>`;
        return `<div class="trq-priority">${body}</div>`;
      };
      return {
        key: JSON.stringify([kind, vacant, c._id, emp?._id, emp?.lastTrainedAt, r.hand?.drawnAt, r.left, r.staff ?? entry.employees.length]),
        product: c.itemCode, companies: [c._id], title, subtitle: hire ? plural(r.cap - r.staff, 'open slot') : name,
        negative: vacant || gain < 0, kind: vacant ? 'net gain' : hand ? 'Hand waiting' : firing ? 'Fire' : amount.includes('PP') ? 'per 10 energy' : 'career gain',
        heading: train ? 'Train ' + emp.name : undefined, headingHtml: hire ? undefined : `${hand ? '' : train ? 'Train ' : firing ? 'Fire ' : 'Replace '}${employeeLink(emp)}${awayTag(emp)}`,
        ...(lifetime != null ? { gainOf: 'Career gain', daily: `${gainLabel(lifetime / days, 3)}/day` } : {}),
        ...(hire ? { head: () => ({ picture: companyTile(c) }), daily: vacant ? 'net gain' : 'per 10 energy, before moves' } : {}),
        ...(leaving ? { daily: 'Career gain', head: () => ({ picture: companyTile(c), under: `<div class="trq-meta">${companyLink(c)}</div>` }) } : {}),
        amount, detail, employeeId: emp?._id, careerGain: hire ? amount : firing ? host.market?.ppValue > 0 ? gainLabel(-keep.stay * host.market.ppValue) : null : lifetime != null ? gainLabel(lifetime, 3) : gain != null ? amount : null,
      };
    }

    return { row: priorityRow };
  }

  return { create };
})();
if (typeof module !== 'undefined') module.exports = EmployeePriorities;
