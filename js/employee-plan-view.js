// The overview owns navigation and review marks. The planner and energy
// feed supply the steps, in their original order, and all monetary values.
const EmployeePlanView = (() => {
  const modes = ['Planner', 'Train', 'Hire', 'Employees', 'Companies'];
  const titles = ['Recommended steps', 'Training priorities', 'Recruit or replace', 'Employees', 'Companies'];
  const tools = [
    [['settings', 'Plan settings'], ['assignments', 'Full report']],
    [['train', 'Training cards']],
    [['hire', 'Compare candidates'], ['keep', 'Keep or replace']],
    [['employees', 'Compare stats']],
    [['products', 'Compare products'], ['managers', 'Managers']],
  ];
  function mount(root, { esc, productIcon, lineup, navigate = () => {} }) {
    const players = new Map();
    const narrow = matchMedia('(max-width: 860px)');
    let data, state;
    const queue = () => root.querySelector('.trq-list');
    const page = () => state.pages[state.mode];
    const directory = (mode = state.mode) => mode >= 3;
    const rows = () => {
      const all = data.groups[state.mode];
      if (!directory()) return all;
      const q = page().query.trim().toLowerCase();
      const items = q ? all.filter(r => r.search.includes(q)) : all.slice();
      if (page().sort === 'profit') items.sort((a, b) => (b.profit ?? -Infinity) - (a.profit ?? -Infinity));
      if (page().sort === 'name') items.sort((a, b) => a.title.localeCompare(b.title));
      if (page().sort === 'days') items.sort((a, b) => a.days - b.days);
      return items;
    };
    const index = (items = rows()) => Math.max(0, items.findIndex(r => r.key === page().key));
    const action = (id, label, attrs = '') =>
      `<button type="button" data-queue="${id}" ${attrs}>${label}</button>`;

    function tabs() {
      return `<nav class="trq-nav" aria-label="Employee training">
        ${modes.map((label, i) => {
          const items = data.groups[i] ?? [];
          const left = directory(i) ? 0 : items.filter(r => !state.pages[i].reviewed.has(r.key)).length;
          const hint = `${left} unreviewed recommendation${left === 1 ? '' : 's'}`;
          const indicator = left ? ` data-unreviewed="${left}" title="${hint}" aria-label="${label}, ${hint}"` : '';
          return action('mode-' + i, `${label} <b>${items.length}</b>`, `aria-pressed="${state.mode === i}"${indicator}`);
        }).join('')}
        <button type="button" class="trq-options" aria-label="${modes[state.mode]} options"
          aria-controls="trq-tools" aria-expanded="false">
          <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
            <circle cx="3" cy="10" r="1.8"/><circle cx="10" cy="10" r="1.8"/><circle cx="17" cy="10" r="1.8"/>
          </svg>
        </button>
        <div class="trq-tools" id="trq-tools">${tools[state.mode].map(([tab, text]) =>
          `<button type="button" data-go-tab="${tab}">${text}</button>`).join('')}</div>
      </nav>`;
    }

    function filters(n) {
      const employees = state.mode === 3;
      return `<div class="trq-bar"><h3>${titles[state.mode]}</h3><small>${n} of ${data.groups[state.mode].length}</small></div>
        <div class="trq-filters"><input type="search" aria-label="Search ${titles[state.mode]}" data-search
          placeholder="${employees ? 'Name, trait or company' : 'Company, product or manager'}" value="${esc(page().query)}">
          <select aria-label="Sort by" data-order>${[['', 'Roster order'], ['name', 'Name'], ['profit', 'Profit / day'],
            ...(employees ? [['days', 'Retiring first']] : [])].map(([key, text]) =>
              `<option value="${key}" ${key === page().sort ? 'selected' : ''}>${text}</option>`).join('')}</select>
        </div>`;
    }

    function list(items, at) {
      const count = items.filter(r => page().reviewed.has(r.key)).length;
      return `<section class="trq-box trq-master">
        ${directory() ? filters(items.length) : `<div class="trq-bar"><h3>${titles[state.mode]}</h3><small>${count} / ${items.length} reviewed</small></div>
        <div class="trq-progress"><i style="width:${100 * count / items.length}%"></i></div>`}
        <div class="trq-list">${!items.length ? '<p class="trq-body">No matches. Try a different search.</p>' : items.map((r, i) => action('row-' + i,
          `<small>${page().reviewed.has(r.key) ? '✓' : i + 1}</small>${productIcon(r.product)}
           <span><strong>${esc(r.title)}</strong><small>${esc(r.subtitle)}</small></span>
           <span><strong class="${r.negative ? 'tr-warn' : 'trq-gain'}">${esc(r.amount)}</strong><small>${esc(r.kind)}</small></span>`,
          `aria-current="${i === at}"`)).join('')}</div>
      </section>`;
    }

    function detail(row, at) {
      const reviewed = page().reviewed.has(row.key);
      const planned = data.planned && state.after;
      const roster = directory() ? 'Employees & tools' : state.mode === 0
        ? 'Company line-up · ' + row.companies.length : planned ? 'Planned staff' : 'Current staff';
      return `<section class="trq-box trq-detail" tabindex="-1">
        <div class="trq-bar">${action('back', '‹ List')}<small>${at + 1} of ${rows().length}</small>
          ${action('prev', '← Previous', at ? '' : 'disabled')}
          ${action('next', 'Next →', at + 1 === rows().length ? 'disabled' : '')}</div>
        <div class="trq-body">
          <div class="trq-heading">
            <div>${row.context ? `<small>${esc(row.context)}</small>` : ''}<h3>${esc(row.heading || row.title)}</h3></div>
            ${row.careerGain ? `<div class="trq-head-gain"><strong class="${row.negative ? 'trq-negative' : 'trq-gain'}">${esc(row.careerGain)}</strong>
              <small>${esc(row.daily || 'Estimated career gain')}</small></div>` : ''}
          </div>
          ${row.detail()}
          ${row.companies.length ? `<details class="trq-lineup"${state.mode !== 0 || row.expandLineup ? ' open' : ''}><summary>${roster}</summary>
            ${data.planned ? `<div class="trq-choice">${['Current', 'Planned'].map((s, i) =>
              action('lineup-' + i, s, `aria-pressed="${state.after === !!i}"`)).join('')}</div>` : ''}
            ${lineup(row.companies, planned, directory(), row.employeeId)}
          </details>` : ''}
        </div>
        ${directory() ? '' : `<div class="trq-bar">${action('review', reviewed ? '✓ Reviewed' : 'Mark reviewed', `aria-pressed="${reviewed}"`)}
          <small>This visit only</small></div>`}
      </section>`;
    }

    function remember() {
      const totals = root.querySelector('.tr-breakdown');
      if (totals) state.summary = totals.open;
      const q = queue();
      if (q?.clientHeight) {
        if (state.mode === 0 && narrow.matches) page().listY = window.scrollY;
        else page().scroll = q.scrollTop;
      }
    }

    function draw({ focus, preserve = false } = {}) {
      const items = rows(), at = index(items), row = items[at];
      const same = row && page().shown === row.key;
      page().shown = row?.key;
      if (row && !data.pending && page().key && page().key !== row.key) page().key = null;
      const active = root.contains(document.activeElement) ? document.activeElement.dataset.queue : null;
      const opened = preserve && same ? [...root.querySelectorAll('.trq-grid details')].map(d => d.open) : [];
      root.classList.toggle('trq-reading', state.reading && !!row);
      const field = root.querySelector('[data-search]:focus, [data-order]:focus');
      const caret = field?.selectionStart;
      const optionsOpen = preserve && options()?.getAttribute('aria-expanded') === 'true';
      const stats = state.mode === 0 && data.breakdown
        ? `<details class="tr-breakdown" ${state.summary ? 'open' : ''}>
            <summary title="Production and profit summary">${data.stats}</summary>
            <div class="trq-totals">${data.breakdown}</div>
          </details>`
        : data.metrics?.[state.mode] || data.stats;
      root.innerHTML = tabs() + stats + (state.mode === 0 ? data.notice : '') +
        (state.back.length ? action('return', '‹ Back to ' + esc(state.back.at(-1).label), 'class="tr-link trq-return"') : '') +
        (row || directory() ? `<div class="trq-grid${state.mode === 0 ? ' trq-planner' : ''}">${list(items, at)}${row ? detail(row, at) : ''}</div>`
          : `<div class="trq-box trq-body">${data.empty[state.mode]}</div>`);
      root.querySelectorAll('.trq-grid details').forEach((d, i) => { if (i < opened.length) d.open = opened[i]; });
      if (optionsOpen) options().setAttribute('aria-expanded', 'true');
      const q = queue(), selected = q?.querySelector('[aria-current=true]');
      if (state.mode !== 0 && selected && q.clientHeight) {
        q.scrollTop = page().scroll;
        const top = selected.offsetTop;
        if (top < q.scrollTop) q.scrollTop = top;
        if (top + selected.offsetHeight > q.scrollTop + q.clientHeight)
          q.scrollTop = top + selected.offsetHeight - q.clientHeight;
      }
      const target = focus === 'detail' ? root.querySelector('.trq-detail')
        : focus === 'selected' || focus === 'list' ? selected : root.querySelector(`[data-queue="${focus || active}"]`);
      if (field && !focus) {
        const input = root.querySelector(field.matches('[data-search]') ? '[data-search]' : '[data-order]');
        input?.focus({ preventScroll: true });
        if (caret != null) input?.setSelectionRange(caret, caret);
      } else target?.focus({ preventScroll: true });
      if (state.mode === 0 && focus === 'list') {
        if (page().listY != null) window.scrollTo(0, page().listY);
        selected?.scrollIntoView({ block: 'nearest' });
      } else if (narrow.matches && target && (focus === 'detail' || focus === 'list')) {
        const box = target.closest('.trq-box');
        if (box.getBoundingClientRect().top < 70 || box.getBoundingClientRect().top > window.innerHeight * .42)
          box.scrollIntoView({ block: 'start' });
      }
    }

    function select(i) {
      const row = rows()[i];
      if (!row) return;
      page().key = row.key;
      state.reading = true;
      state.after = state.mode === 0;
      changed();
      draw({ focus: narrow.matches ? 'detail' : document.activeElement?.closest('.trq-list') ? 'selected' : undefined });
      if (state.mode === 0 && !narrow.matches) {
        queue()?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
        const detail = root.querySelector('.trq-detail');
        if (detail && detail.getBoundingClientRect().top < 70) detail.scrollIntoView({ block: 'start' });
      }
    }

    function changed() {
      navigate(modes[state.mode].toLowerCase(), directory() ? page().key : null);
    }

    function go(mode, key, linked = false) {
      if (!state || mode < 0) return;
      remember();
      if (linked) state.back.push({ resume: linked.resume, label: linked.label || modes[state.mode], mode: state.mode, reading: state.reading, after: state.after,
        page: { ...page() }, y: window.scrollY, open: [...root.querySelectorAll('.trq-grid details')].map(d => d.open) });
      else state.back.length = 0;
      state.mode = mode;
      state.reading = false;
      state.after = state.mode === 0;
      if (key && data.groups[mode].some(r => r.key === key)) {
        page().query = '';
        page().key = key;
        state.reading = true;
      }
      draw({ focus: linked ? 'detail' : undefined });
      if (linked) root.querySelector('.trq-return')?.scrollIntoView({ block: 'start' });
      changed();
    }

    const options = () => root.querySelector('.trq-options');
    const closeOptions = () => options()?.setAttribute('aria-expanded', 'false');
    document.addEventListener('pointerdown', e => {
      if (!e.target.closest('.trq-nav')) closeOptions();
    });
    document.addEventListener('focusin', e => {
      if (!e.target.closest('.trq-nav')) closeOptions();
    });
    root.addEventListener('input', e => {
      if (!e.target.matches('[data-search], [data-order]')) return;
      page()[e.target.matches('[data-search]') ? 'query' : 'sort'] = e.target.value;
      page().scroll = 0;
      state.reading = false;
      if (e.target.matches('[data-search]')) page().key = null;
      draw();
      changed();
    });
    root.addEventListener('click', e => {
      const button = e.target.closest('[data-queue]');
      if (!button) {
        const toggle = e.target.closest('.trq-options');
        if (toggle) toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'));
        else closeOptions();
        return;
      }
      remember();
      const [cmd, n] = button.dataset.queue.split('-');
      if (cmd === 'mode') go(Number(n));
      else if (cmd === 'return') {
        const back = state.back.pop();
        Object.assign(state, { mode: back.mode, after: back.after, reading: back.reading });
        state.pages[state.mode] = back.page;
        draw();
        root.querySelectorAll('.trq-grid details').forEach((d, i) => { d.open = back.open[i]; });
        window.scrollTo(0, back.y);
        changed();
        back.resume?.();
      } else if (cmd === 'back') {
        state.reading = false;
        draw({ focus: 'list' });
      } else if (cmd === 'review') {
        const { key } = rows()[index()], { reviewed } = page();
        page().key = key;
        if (!reviewed.delete(key)) reviewed.add(key);
        draw({ preserve: true });
      } else if (cmd === 'lineup') {
        state.after = n === '1';
        draw({ preserve: true });
      } else select(cmd === 'row' ? Number(n) : index() + (cmd === 'next' ? 1 : -1));
    });
    root.addEventListener('keydown', e => {
      if (e.key === 'Escape' && options()?.getAttribute('aria-expanded') === 'true') {
        closeOptions();
        options()?.focus();
        return;
      }
      if (e.target.closest('.trq-filters') || !e.target.closest('.trq-grid') || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === 'Escape' && narrow.matches) root.querySelector('[data-queue=back]')?.click();
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        remember();
        select(index() + (e.key === 'ArrowRight' ? 1 : -1));
      }
    });

    const render = next => {
      if (state) remember();
      const samePlayer = data?.player === next.player;
      data = next;
      if (!players.has(data.player)) players.set(data.player, {
        mode: 0, back: [], after: true, reading: false,
        pages: modes.map(() => ({ key: null, scroll: 0, query: '', sort: '', reviewed: new Set() })),
      });
      state = players.get(data.player);
      draw({ preserve: samePlayer });
    };
    render.go = (name, key, linked) => go(modes.findIndex(m => m.toLowerCase() === name), key, linked);
    return render;
  }
  return { mount };
})();
