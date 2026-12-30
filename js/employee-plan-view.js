// The overview owns navigation and review marks. The planner and energy
// feed supply the steps, in their original order, and all monetary values.
//
// A place in it is a tab (`mode`) and, once one is opened, an entry of its list
// (`item`: an employee's or a company's id, or a short name for a step). The
// page keeps places in the browser's history through `places`:
//   push(place, open)  the player went somewhere: open is 'list' for an entry
//                      opened from its list, 'link' for a page linked from
//                      another, with place.label naming where it came from
//   replace(place)     the same step under another address (a search typed, a
//                      step the plan no longer has)
//   back(open)         return to where that was opened from; false when there
//                      is no such place, as after following a link to here
//   from()             the label of the page this one was linked from, or null
//   leaving()          called before a push, while the old place is on show
// and shows an earlier one again with render.show(mode, item, spot), `spot`
// being what render.spot() said of it when it was left.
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
  // How an entry is named in the address: an id as it is, a step's long key as a short hash.
  const nameOf = key => {
    if (key == null || /^[\w-]+$/.test(key)) return key ?? null;
    let h = 0xcbf29ce484222325n;
    for (const ch of key) h = BigInt.asUintN(64, (h ^ BigInt(ch.codePointAt(0))) * 0x100000001b3n);
    return h.toString(36);
  };
  function mount(root, { esc, productIcon, lineup, places }) {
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
          const items = data.groups[i];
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
          `<small>${page().reviewed.has(r.key) ? '✓' : i + 1}</small>${r.icon || productIcon(r.product)}
           <span><strong>${esc(r.title)}</strong><small>${esc(r.subtitle)}</small></span>
           <span><strong class="${r.negative ? 'tr-warn' : 'trq-gain'}">${esc(r.amount)}</strong><small>${esc(r.kind)}</small></span>`,
          `aria-current="${i === at}"`)).join('')}</div>
      </section>`;
    }

    function detail(row, at) {
      const reviewed = page().reviewed.has(row.key);
      const planned = data.planned && state.after;
      const roster = directory() ? 'Employees & tools' : planned ? 'Planned staff' : 'Current staff';
      // A picture beside the title, a line under it and links in the corner, for an entry that has them.
      const head = row.head?.();
      return `<section class="trq-box trq-detail" tabindex="-1">
        <div class="trq-bar">${action('back', '‹ List')}<small>${at + 1} of ${rows().length}</small>
          ${action('prev', '← Previous', at ? '' : 'disabled')}
          ${action('next', 'Next →', at + 1 === rows().length ? 'disabled' : '')}</div>
        <div class="trq-body">
          <div class="trq-heading${head ? ' has-picture' : ''}">${head?.picture || ''}
            <div>${row.context ? `<small>${esc(row.context)}</small>` : ''}<h3>${row.headingHtml || esc(row.heading || row.title)}</h3>${head?.under || ''}</div>${head?.corner || ''}
            ${row.careerGain ? `<div class="trq-head-gain"><strong class="${row.negative ? 'trq-negative' : 'trq-gain'}">${esc(row.careerGain)}</strong>
              ${row.gainOf ? `<small>${esc(row.gainOf)}</small> ` : ''}<small>${esc(row.daily || 'Estimated career gain')}</small></div>` : ''}
          </div>
          ${row.detail()}
          ${state.mode !== 0 && row.companies.length ? `<details class="trq-lineup" open><summary>${roster}</summary>
            ${data.planned ? `<div class="trq-choice">${['Current', 'Planned'].map((s, i) =>
              action('lineup-' + i, s, `aria-pressed="${state.after === !!i}"`)).join('')}</div>` : ''}
            ${lineup(row.companies, planned, directory(), row.employeeId)}
          </details>` : ''}
        </div>
        ${directory() ? '' : `<div class="trq-bar">${action('review', reviewed ? 'Reviewed' : 'Mark reviewed', `class="trq-check" aria-pressed="${reviewed}"`)}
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
        (places.from() ? action('return', '‹ Back to ' + esc(places.from()), 'class="tr-link trq-return"') : '') +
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
        : focus === 'selected' || focus === 'list' ? selected : root.querySelector(`[data-queue="${active}"]`);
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

    // `held`: an arrow key held down, which runs through the list in one step.
    function select(i, held = false) {
      const row = rows()[i];
      if (!row) return;
      // Beside the list, the first entry is on show before it is opened.
      const shown = !narrow.matches && row.key === page().shown;
      const open = state.reading ? undefined : 'list';
      state.want = null;
      leave(() => {
        page().key = row.key;
        state.reading = true;
        state.after = false;
      }, held || shown ? null : { open });
      draw({ focus: narrow.matches ? 'detail' : document.activeElement?.closest('.trq-list') ? 'selected' : undefined });
      if (state.mode === 0 && !narrow.matches) {
        queue()?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
        const detail = root.querySelector('.trq-detail');
        if (detail && detail.getBoundingClientRect().top < 70) detail.scrollIntoView({ block: 'start' });
      }
    }

    const place = () => ({ mode: modes[state.mode].toLowerCase(), item: state.want ?? (state.reading ? nameOf(page().key) : null) });
    // Moves with `move`, then puts the new place in the history: a step of
    // its own, or with no `step` under the address of the one it was.
    function leave(move, step) {
      if (step) places.leaving();
      move();
      state.at = place().item;
      if (step) places.push({ ...place(), label: step.label, spot: { key: page().key } }, step.open);
      else places.replace(place());
    }

    const find = (mode, item) => item && data.groups[mode].find(r => nameOf(r.key) === item);

    // Opens a tab, or with `from` an entry of it linked from another page (from.label).
    function go(mode, key, from) {
      remember();
      // Beside its list the tab already open has nothing more to show.
      if (!from && mode === state.mode && !narrow.matches) { draw(); return; }
      const label = from && (from.label || modes[state.mode]);
      leave(() => {
        const row = from && find(mode, nameOf(key));
        state.want = null;
        state.mode = mode;
        state.reading = !!row;
        state.after = false;
        if (row) {
          page().query = '';
          page().key = row.key;
        }
      }, { label, open: from ? 'link' : 'tab' });
      draw({ focus: from ? 'detail' : undefined });
      if (from) root.querySelector('.trq-return')?.scrollIntoView({ block: 'start' });
    }

    // What a place looked like, beyond its address.
    const spot = () => state ? { key: page().key, query: page().query, after: state.after, y: window.scrollY,
      open: [...root.querySelectorAll('.trq-grid details')].map(d => d.open) } : null;

    // Shows the place a link or the browser's Back and Forward ask for.
    function show(mode, item, was) {
      if (!state || mode < 0) return;
      remember();
      const closing = state.reading && state.mode === mode && !item;
      const row = find(mode, item);
      state.mode = mode;
      state.reading = !!row;
      // A step the plan still being made may yet have.
      state.want = item && !row && data.waiting ? item : null;
      state.after = was?.after ?? false;
      if (was?.query != null) page().query = was.query;
      if (row) {
        page().key = row.key;
        if (!rows().includes(row)) page().query = '';
      } else if (!narrow.matches) page().key = was?.key ?? null;
      draw({ focus: closing && narrow.matches ? 'list' : undefined });
      if (was?.open) root.querySelectorAll('.trq-grid details').forEach((d, i) => { if (i < was.open.length) d.open = was.open[i]; });
      if (was?.y != null) window.scrollTo(0, was.y);
      state.at = place().item;
      places.replace(place());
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
      leave(() => {
        state.want = null;
        // Sorting beside the open entry leaves it open.
        if (e.target.matches('[data-search]')) page().key = null;
        state.reading = state.reading && !narrow.matches && !!page().key;
      });
      draw();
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
      else if (cmd === 'return') places.back('link');
      else if (cmd === 'back') {
        if (places.back('list')) return;
        leave(() => { state.want = null; state.reading = false; }, {});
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
        select(index() + (e.key === 'ArrowRight' ? 1 : -1), e.repeat);
      }
    });

    const render = next => {
      if (state) remember();
      const samePlayer = data?.player === next.player;
      data = next;
      if (!players.has(data.player)) players.set(data.player, {
        mode: 0, after: true, reading: false, want: null, at: null,
        pages: modes.map(() => ({ key: null, scroll: 0, query: '', sort: '', reviewed: new Set() })),
      });
      state = players.get(data.player);
      if (state.want) {
        const row = find(state.mode, state.want);
        if (row) {
          page().key = row.key;
          state.reading = true;
        }
        if (row || !data.waiting) state.want = null;
      }
      draw({ preserve: samePlayer });
      // The plan changed under the step on show: its address goes with it.
      if (samePlayer && state.at !== place().item) leave(() => {});
    };
    const modeOf = name => modes.findIndex(m => m.toLowerCase() === name);
    render.go = (name, key, from) => go(modeOf(name), key, from);
    render.show = (name, item, was) => show(modeOf(name), item, was);
    render.spot = spot;
    return render;
  }
  return { mount };
})();
