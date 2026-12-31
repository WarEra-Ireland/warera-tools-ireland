/*
 *  DOCK
 *  The tools' place in the game's page: a small tab on the page's edge that
 *  opens a drawer, one view at a time. Everything sits in a shadow root, so
 *  the game's styles and the tools' leave each other alone. It is drawn in
 *  the game's own look (GameLook), and its type is inherited from the game.
 *
 *  The tab keeps out of the game's way. Until the player has put it
 *  somewhere, it looks for a stretch of either edge with nothing of the
 *  game's to press under it; dragged, it stays where it was left, on either
 *  edge, from one page to the next.
 *
 *  The drawer opens on the tab's edge, the window's full height, or across
 *  the bottom of a narrow window. The player can move it by its head and
 *  size it by any edge or corner; it stays where it was left, kept inside
 *  the window, until put back (the head's button, or a double-click on it).
 *
 *  A view: { name, title, href (the full tool on the site, optional), css,
 *  mount(el), shown(), hidden() }. What every view is made of is drawn
 *  here, so the same thing looks the same in each: a section (.sec) under
 *  its heading (.sec-head), a verb to act on as an edged badge (.verb with
 *  .go, .hold, .stop or .mind), a fact as a flat one (.tag), a bar's
 *  track (.track), a headline figure (.figure), what a bar's colours stand
 *  for (.legend), a link to the rest on the site (.more), and what is being
 *  read or when it was (.status and .steps, both progress()'s).
 *
 *  A setting of the tools' is a switch under the list of views: { name,
 *  title, about, on() (null while it can't be said, or changed), set(on) }.
 */
const Dock = (() => {
  const SITE = 'https://we.hawtre.net/';
  // The tab's side, in pixels, and how far a press may wander and still be a tap.
  const TAB = 30, SLOP = 8;
  // Where the tab may settle by itself, as shares of the window's height, the likeliest first.
  const HEIGHTS = [0.4, 0.5, 0.6, 0.3, 0.7, 0.2, 0.8];
  // What of the game's can be pressed: the tab does not settle over any of it.
  const PRESSABLE = 'a, button, input, select, textarea, [role="button"], [aria-haspopup], [tabindex]';
  // The drawer: its width at the edge, the window width under which it opens
  // across the bottom instead, the share of the height it takes there, and
  // the smallest the player may size it to.
  const WIDE = 380, NARROW = 600, LOW = 0.55, MIN_W = 260, MIN_H = 160;
  // Grips to size the drawer by: its edges and corners.
  const GRIPS = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
  const CSS = `
    :host { position: fixed; top: 0; right: 0; width: 0; height: 100%; z-index: 2147483000; ${GameLook.vars}
      color: var(--text); font-size: .85rem; line-height: 1.3; font-weight: var(--app-font-weight, 600);
      letter-spacing: var(--app-font-tracking, normal); text-align: left; text-transform: none; }
    * { box-sizing: border-box; }
    button { font: inherit; color: inherit; cursor: pointer; }
    a { color: inherit; text-decoration: none; }
    :focus-visible { outline: 2px dashed var(--focus); outline-offset: 1px; }
    .key { ${GameLook.key} }
    .key:hover { ${GameLook.keyLit} }
    .key:disabled { opacity: .5; cursor: default; }
    .tab { position: fixed; width: ${TAB}px; height: ${TAB}px; display: grid; place-items: center; padding: 0; touch-action: none;
      box-shadow: 0 0 0 1px var(--edge), 0 2px 10px rgb(0 0 0 / .5); }
    .tab[data-side="right"] { right: 0; border-right: 0; border-radius: 6px 0 0 6px; }
    .tab[data-side="left"] { left: 0; border-left: 0; border-radius: 0 6px 6px 0; }
    .tab[data-here]::after { content: ""; position: absolute; top: 3px; width: 6px; height: 6px; border-radius: 99px; background: var(--go);
      box-shadow: 0 0 0 1px var(--edge); }
    .tab[data-side="right"]::after { left: 3px; }
    .tab[data-side="left"]::after { right: 3px; }
    .tab[data-note]::before { content: ""; position: absolute; bottom: 3px; width: 6px; height: 6px; border-radius: 99px; background: var(--warn);
      box-shadow: 0 0 0 1px var(--edge); }
    .tab[data-side="right"]::before { left: 3px; }
    .tab[data-side="left"]::before { right: 3px; }
    .flag { width: 15px; height: 10px; border-radius: 2px; flex: none; }
    .drawer { position: fixed; z-index: 3; display: flex; flex-direction: column; background: var(--card);
      box-shadow: 0 0 0 1px var(--edge), -2px 2px 14px rgb(0 0 0 / .6); }
    .drawer[data-moved] { border-radius: 6px; }
    .drawer[data-moved] .head { border-radius: 6px 6px 0 0; }
    .drawer[data-moved] .foot { border-radius: 0 0 6px 6px; }
    .drawer[data-moving] { user-select: none; }
    .head { touch-action: none; cursor: grab; }
    .drawer[data-moving] .head { cursor: grabbing; }
    .grip { position: absolute; z-index: 2; touch-action: none; }
    .grip[data-edge="n"], .grip[data-edge="s"] { left: 12px; right: 12px; height: 10px; cursor: ns-resize; }
    .grip[data-edge="e"], .grip[data-edge="w"] { top: 12px; bottom: 12px; width: 10px; cursor: ew-resize; }
    .grip[data-edge="n"] { top: -5px; } .grip[data-edge="s"] { bottom: -5px; }
    .grip[data-edge="e"] { right: -5px; } .grip[data-edge="w"] { left: -5px; }
    .grip[data-edge$="e"]:is([data-edge^="n"], [data-edge^="s"]), .grip[data-edge$="w"]:is([data-edge^="n"], [data-edge^="s"]) { width: 22px; height: 22px; }
    .grip[data-edge^="n"]:not([data-edge="n"]) { top: -6px; } .grip[data-edge^="s"]:not([data-edge="s"]) { bottom: -6px; }
    .grip[data-edge$="e"]:not([data-edge="e"]) { right: -6px; } .grip[data-edge$="w"]:not([data-edge="w"]) { left: -6px; }
    .grip[data-edge="ne"], .grip[data-edge="sw"] { cursor: nesw-resize; }
    .grip[data-edge="nw"], .grip[data-edge="se"] { cursor: nwse-resize; }
    .grip[data-edge="se"]::after { content: ""; position: absolute; right: 9px; bottom: 9px; width: 8px; height: 8px;
      border-right: 2px solid var(--muted); border-bottom: 2px solid var(--muted); opacity: .6; }
    .drawer[hidden], .tab[hidden], .full[hidden], .icon[hidden], .view[hidden] { display: none; }
    .head { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: var(--page); box-shadow: 0 1px 0 var(--edge); z-index: 1; }
    .head h2 { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; margin: 0; font-size: 1rem; white-space: nowrap; ${GameLook.titleFont} }
    .head h2 span { overflow: hidden; text-overflow: ellipsis; }
    .full { padding: 3px 8px; font-size: .75rem; white-space: nowrap; }
    .icon { width: 26px; height: 26px; display: grid; place-items: center; padding: 0; }
    .drawer > .note { padding: 6px 12px; font-size: .8rem; color: var(--text); box-shadow: 0 1px 0 var(--edge); }
    .note a { text-decoration: underline; }
    .body { flex: 1; overflow-y: auto; overscroll-behavior: contain; padding: 8px; }
    .view { display: flex; flex-direction: column; gap: 8px; }
    .foot { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 6px 12px; background: var(--page); box-shadow: 0 -1px 0 var(--edge);
      font-size: .75rem; color: var(--muted); }
    .foot button { padding: 2px 8px; background: none; border: 1px solid transparent; border-bottom-width: 2px; border-radius: 6px; white-space: nowrap; }
    .foot button[aria-pressed="true"] { ${GameLook.key} }
    .foot > span { margin-left: auto; }
    .foot hr { flex: 0 0 100%; height: 1px; margin: 2px 0; border: 0; background: var(--line); }
    .foot .switch { display: flex; align-items: center; gap: 8px; color: var(--text); }
    .foot .switch small { margin-left: 5px; font-size: .75rem; color: var(--muted); }
    .foot .switch i { position: relative; flex: none; width: 30px; height: 16px; border-radius: 99px; background: rgb(0 0 0 / .5); border: 1px solid ${GameLook.schemes.gray.edge}; }
    .foot .switch i::after { content: ""; position: absolute; top: 2px; left: 2px; width: 10px; height: 10px; border-radius: 99px; background: var(--muted); transition: left .12s; }
    .foot .switch em { min-width: 1.6em; font-style: normal; }
    .foot .switch[aria-checked="true"] i { background: ${GameLook.bar('green')}; border-color: ${GameLook.schemes.green.lit}; }
    .foot .switch[aria-checked="true"] i::after { left: 16px; background: #fff; }
    .foot .switch[aria-checked="true"] em { color: var(--go); }
    .foot .switch:disabled { opacity: .5; cursor: default; }
    [data-tools] { display:none; }
    @media (max-width: ${NARROW - 1}px), (pointer: coarse) {
      .head h2 > .flag, .foot { display:none; }
      [data-tools] { display:flex; align-items:center; justify-content:center; gap:5px; padding:0 6px; min-height:32px; }
      [data-tools]::after { content:'▾'; }
      [data-tools][aria-expanded=true]::after { content:'▴'; }
      .foot[data-open] { display:flex; flex-flow:column nowrap; align-items:stretch; position:absolute;
        top:var(--menu-top); left:8px; width:min(216px, calc(100% - 16px)); z-index:3; padding:6px;
        max-height:calc(100% - var(--menu-top) - 6px); overflow-y:auto; overscroll-behavior:contain;
        border:1px solid var(--line); border-radius:8px; box-shadow:0 6px 16px #0009; }
      .foot button { flex:none; text-align:left; font-size:.875rem; min-height:40px; }
      .foot button[aria-pressed=true]::after { content:'✓'; float:right; color:var(--go); }
      .foot > span { margin:2px 8px; }
      .foot hr { flex-basis:1px; margin:4px 0; }
      .foot .switch > span { flex:1; line-height:1.25; }
      .foot .switch small { display:block; margin-left:0; }
    }
    .note { margin: 0; padding: 4px; font-size: .75rem; line-height: 1.35; color: var(--muted); }
    .warn { color: var(--warn); }
    .sec { padding: 10px 12px; background: var(--page); border-radius: 6px; box-shadow: 0 0 0 1px var(--edge); }
    .sec-head { display: flex; align-items: center; gap: 8px; }
    .sec-head h3 { margin: 0; font-size: .75rem; font-weight: inherit; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
    .grow { flex: 1; }
    .go { ${GameLook.badge('green', true)} }
    .hold { ${GameLook.badge('gray', true)} }
    .stop { ${GameLook.badge('red', true)} }
    .mind { ${GameLook.badge('amber', true)} }
    .verb { padding: 0 7px; font-size: .85rem; line-height: 17px; }
    .tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 9px; }
    .tag { ${GameLook.badge('gray')} }
    .tag.up { ${GameLook.badge('green')} }
    .tag.down { ${GameLook.badge('red')} }
    .tag.warn { ${GameLook.badge('amber')} }
    .status { display: flex; align-items: center; gap: 8px; min-height: 22px; padding: 0 4px; font-size: .75rem; color: var(--muted); }
    .status button { margin-left: auto; padding: 0 8px; }
    .steps { display: flex; gap: 3px; padding: 0 4px; }
    .steps i { flex: 1; height: 6px; border-radius: 99px; background: rgb(0 0 0 / .5); overflow: hidden; }
    .steps i.done { background: ${GameLook.bar('green')}; }
    .steps i.on b { display: block; width: 45%; height: 100%; border-radius: 99px; background: ${GameLook.bar('green')}; animation: slide 1s ease-in-out infinite alternate; }
    @keyframes slide { from { transform: translateX(0); } to { transform: translateX(122%); } }
    @media (prefers-reduced-motion: reduce) { .steps i.on b { animation: none; width: 100%; opacity: .5; } }
    .figure { display: flex; align-items: baseline; gap: 6px; margin-top: 6px; color: var(--muted); }
    .figure b { font-size: 1.5rem; line-height: 1.1; color: var(--text); font-variant-numeric: tabular-nums; ${GameLook.titleFont} ${GameLook.stroke} }
    .legend { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 8px; font-size: .75rem; color: var(--muted); }
    .legend > * { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
    .more { display: block; padding-top: 6px; border-top: 1px solid var(--line); font-size: .75rem; color: var(--muted); }
    .more:hover { color: var(--text); }
    .track { display: flex; height: 8px; border-radius: 99px; background: rgb(0 0 0 / .5); overflow: hidden; }
  `;
  const FLAG = `<svg class="flag" viewBox="0 0 3 2" aria-hidden="true"><rect width="1" height="2" fill="#009A49"/><rect x="1" width="1" height="2" fill="#fff"/><rect x="2" width="1" height="2" fill="#FF7900"/></svg>`;

  const views = new Map(), mounted = new Map(), switches = new Map();
  let host = null, root = null, $ = null, current = null, routed = null;
  // Where the tab is: { side, at (its middle, as a share of the window's
  // height), chosen (the player put it there) }.
  let place = { side: 'right', at: HEIGHTS[0], chosen: false };
  // Where the player left the drawer, in pixels from the window's top left
  // ({ x, y, w, h }), or null while it opens in its own place.
  let spot = null;

  function mount() {
    // One left by an earlier version of the extension, updated while the game was open: nothing runs it any more.
    document.getElementById('irish-tools')?.remove();
    host = document.createElement('div');
    host.id = 'irish-tools';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}${[...views.values()].map(v => v.css || '').join('')}</style>
      <button type="button" class="tab key" aria-expanded="false">${FLAG}</button>
      <aside class="drawer" aria-label="Irish tools" hidden>
        <div class="head" title="Drag to move"><button type="button" class="key" data-tools aria-label="Switch tools" title="Switch tools" aria-expanded="false" aria-controls="tool-list">${FLAG}</button><h2>${FLAG}<span></span></h2><a class="full key" target="_blank" rel="noopener">Full tool ↗</a>
          <button type="button" class="icon key" data-back aria-label="Put back in place" title="Put back in place" hidden>↺</button>
          <button type="button" class="icon key" data-close aria-label="Close" title="Close">✕</button></div>
        <p class="note" hidden></p>
        <div class="body"></div>
        <div class="foot" id="tool-list">${[...views.values()].map(v => `<button type="button" data-view="${v.name}" aria-pressed="false">${v.title}</button>`).join('')}
          ${switches.size ? '<hr>' : ''}${[...switches.values()].map(s => `<button type="button" class="switch" role="switch" data-switch="${s.name}"><span>${s.title}<small>${s.about}</small></span><i></i><em aria-hidden="true"></em></button>`).join('')}
          <span>${SCRIPT_VERSION}</span></div>
        ${GRIPS.map(edge => `<div class="grip" data-edge="${edge}" aria-hidden="true"></div>`).join('')}
      </aside>`;
    $ = (sel) => root.querySelector(sel);
    $('[data-close]').addEventListener('click', close);
    $('.foot').addEventListener('click', e => {
      const name = e.target.closest('[data-view]')?.dataset.view, setting = switches.get(e.target.closest('[data-switch]')?.dataset.switch);
      if (name) open(name);
      if (setting) { setting.set(!setting.on()); flick(); }
    });
    $('[data-tools]').addEventListener('click', () => flyout(!$('.foot').hasAttribute('data-open')));
    document.addEventListener('pointerdown', e => {
      if (!$('.foot').hasAttribute('data-open')) return;
      const path = e.composedPath();
      if (!path.includes($('.foot')) && !path.includes($('[data-tools]'))) flyout(false);
    }, true);
    root.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      if ($('.foot').hasAttribute('data-open')) flyout(false);
      else close();
    });
    keep();
    label();
    const kept = Bridge.get('tab', null);
    if (kept?.chosen && (kept.side === 'left' || kept.side === 'right') && kept.at >= 0 && kept.at <= 1) place = kept;
    const left = Bridge.get('drawer', null);
    if (left && [left.x, left.y, left.w, left.h].every(Number.isFinite)) spot = left;
    put();
    holdTab();
    holdDrawer();
    window.addEventListener('resize', () => { flyout(false); put(); lay(); });
    // The game draws its page after the script has started: look for a free place once it has.
    setTimeout(settle, 1500);
    setTimeout(settle, 5000);
    if (Bridge.get('open', false)) open(Bridge.get('view', null));
  }

  /** Puts the dock back if the game's page dropped it. */
  function keep() {
    if (host && !host.isConnected && document.body) document.body.append(host);
  }

  /** A line at the top of the drawer, over every view: markup of the script's own, or null for none. The tab carries a dot while there is one. */
  function note(html) {
    const el = $?.('.drawer > .note');
    if (!el || el.dataset.html === (html || '')) return;
    el.dataset.html = html || '';
    el.innerHTML = html || '';
    el.hidden = !html;
    $('.tab').toggleAttribute('data-note', !!html);
  }

  // The tab names the page's view for a screen reader and on hover, and carries a dot when the page has one.
  function label() {
    const tab = $('.tab'), name = routed ? `Irish tools: ${views.get(routed).title}` : 'Irish tools';
    tab.title = name;
    tab.setAttribute('aria-label', name);
    tab.toggleAttribute('data-here', !!routed);
  }

  // --- The tab's place ---

  function put() {
    const tab = $('.tab');
    tab.dataset.side = place.side;
    tab.style.top = `${Math.round(Math.min(Math.max(innerHeight * place.at - TAB / 2, 4), innerHeight - TAB - 4))}px`;
  }

  // Moves the tab, unless the player has placed it, to the first stretch of
  // an edge with nothing of the game's to press under it.
  function settle() {
    if (place.chosen || $('.tab').hidden) return;
    const tab = $('.tab');
    // Out of the way of the look, or the tab would be found at its own place.
    tab.style.visibility = 'hidden';
    const free = (side, at) => [-TAB / 2, 0, TAB / 2].every(dy => {
      const under = document.elementFromPoint(side === 'right' ? innerWidth - TAB / 2 : TAB / 2, innerHeight * at + dy);
      return under && under !== host && !under.closest(PRESSABLE);
    });
    const found = ['right', 'left'].flatMap(side => HEIGHTS.map(at => ({ side, at }))).find(p => free(p.side, p.at));
    tab.style.visibility = '';
    if (!found) return;
    place = { ...found, chosen: false };
    put();
  }

  // A press that stays put opens the drawer; one that wanders drags the tab,
  // up and down and across to the other edge, and leaves it there.
  function holdTab() {
    const tab = $('.tab');
    let press = null, dragged = false;
    tab.addEventListener('pointerdown', e => {
      press = { x: e.clientX, y: e.clientY };
      dragged = false;
      try { tab.setPointerCapture(e.pointerId); } catch { /* a press with no pointer to hold */ }
    });
    tab.addEventListener('pointermove', e => {
      if (!press || (!dragged && Math.hypot(e.clientX - press.x, e.clientY - press.y) < SLOP)) return;
      dragged = true;
      place = { side: e.clientX < innerWidth / 2 ? 'left' : 'right', at: Math.min(Math.max(e.clientY / innerHeight, 0), 1), chosen: true };
      put();
    });
    const release = () => {
      if (press && dragged) Bridge.set('tab', place);
      press = null;
    };
    tab.addEventListener('pointerup', release);
    tab.addEventListener('pointercancel', release);
    tab.addEventListener('click', () => {
      if (dragged) { dragged = false; return; }
      show();
    });
  }

  // --- The drawer's place ---

  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

  // The drawer's own place: the tab's edge, the full height; across the bottom of a narrow window.
  function home() {
    if (innerWidth < NARROW) {
      const h = Math.round(innerHeight * LOW);
      return { x: 0, y: innerHeight - h, w: innerWidth, h };
    }
    const w = Math.min(WIDE, innerWidth);
    return { x: place.side === 'left' ? 0 : innerWidth - w, y: 0, w, h: innerHeight };
  }

  // A place made to fit the window as it is now, without changing what was kept.
  function fit(p) {
    const w = clamp(p.w, Math.min(MIN_W, innerWidth), innerWidth), h = clamp(p.h, Math.min(MIN_H, innerHeight), innerHeight);
    return { x: clamp(p.x, 0, innerWidth - w), y: clamp(p.y, 0, innerHeight - h), w, h };
  }

  function lay() {
    const drawer = $('.drawer'), p = fit(spot || home());
    Object.assign(drawer.style, { left: `${p.x}px`, top: `${p.y}px`, width: `${p.w}px`, height: `${p.h}px` });
    drawer.toggleAttribute('data-moved', !!spot);
    $('[data-back]').hidden = !spot;
  }

  // Dragging the head moves the drawer; dragging a grip sizes it from that
  // edge or corner. Either leaves it there, kept for the next page.
  function holdDrawer() {
    const drawer = $('.drawer');
    let press = null;
    const start = (e, edge) => {
      if (e.button > 0) return;
      e.preventDefault();
      const r = drawer.getBoundingClientRect();
      press = { edge, x: e.clientX, y: e.clientY, from: { x: r.left, y: r.top, w: r.width, h: r.height }, moved: false };
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* a press with no pointer to hold */ }
    };
    const move = e => {
      if (!press) return;
      const dx = e.clientX - press.x, dy = e.clientY - press.y;
      if (!press.moved && Math.hypot(dx, dy) < SLOP / 2) return;
      press.moved = true;
      drawer.toggleAttribute('data-moving', true);
      const f = press.from;
      if (!press.edge) {
        spot = fit({ ...f, x: f.x + dx, y: f.y + dy });
      } else {
        let { x, y, w, h } = f;
        const minW = Math.min(MIN_W, innerWidth), minH = Math.min(MIN_H, innerHeight);
        if (press.edge.includes('e')) w = clamp(f.w + dx, minW, innerWidth - f.x);
        if (press.edge.includes('s')) h = clamp(f.h + dy, minH, innerHeight - f.y);
        if (press.edge.includes('w')) { x = clamp(f.x + dx, 0, f.x + f.w - minW); w = f.x + f.w - x; }
        if (press.edge.includes('n')) { y = clamp(f.y + dy, 0, f.y + f.h - minH); h = f.y + f.h - y; }
        spot = { x, y, w, h };
      }
      lay();
    };
    const release = () => {
      if (press?.moved) Bridge.set('drawer', spot);
      press = null;
      drawer.removeAttribute('data-moving');
    };
    const head = $('.head');
    head.addEventListener('pointerdown', e => { if (!e.target.closest('a, button')) start(e, null); });
    head.addEventListener('dblclick', e => { if (!e.target.closest('a, button')) putBack(); });
    for (const grip of root.querySelectorAll('.grip')) grip.addEventListener('pointerdown', e => start(e, grip.dataset.edge));
    for (const el of [head, ...root.querySelectorAll('.grip')]) {
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', release);
      el.addEventListener('pointercancel', release);
    }
    $('[data-back]').addEventListener('click', putBack);
  }

  function putBack() {
    spot = null;
    Bridge.set('drawer', null);
    lay();
  }

  // --- The drawer ---

  /** Shows each switch as its setting now is: for whoever changes one, or whom it belongs to, elsewhere. */
  function flick() {
    for (const el of root?.querySelectorAll('[data-switch]') ?? []) {
      const on = switches.get(el.dataset.switch).on();
      el.disabled = on === null;
      el.setAttribute('aria-checked', String(!!on));
      el.querySelector('em').textContent = on === null ? '' : on ? 'On' : 'Off';
    }
  }

  function flyout(show) {
    const menu = $('.foot'), button = $('[data-tools]');
    if (show === menu.hasAttribute('data-open')) return;
    if (show) flick();
    if (show) menu.style.setProperty('--menu-top', $('.head').offsetHeight + 'px');
    menu.toggleAttribute('data-open', show);
    button.setAttribute('aria-expanded', String(show));
    if (show) menu.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
    else button.focus({ preventScroll: true });
  }

  /** Opens the drawer on a view, the first when `name` is none of them. */
  function open(name) {
    flyout(false);
    const view = views.get(name) || views.values().next().value;
    if (current && current !== view.name) { mounted.get(current).hidden = true; views.get(current).hidden?.(); }
    if (!mounted.has(view.name)) {
      const el = document.createElement('div');
      el.className = 'view';
      $('.body').append(el);
      mounted.set(view.name, el);
      view.mount(el);
    }
    mounted.get(view.name).hidden = false;
    current = view.name;
    $('.head h2 span').textContent = view.title;
    $('.full').hidden = !view.href;
    if (view.href) $('.full').href = SITE + view.href;
    for (const b of root.querySelectorAll('[data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === current));
    flick();
    lay();
    $('.drawer').hidden = false;
    $('.tab').hidden = true;
    Bridge.set('open', true);
    Bridge.set('view', current);
    view.shown?.();
  }

  /** Opens the drawer on the view the page calls for, else the one last shown, else the first. */
  function show() {
    open(routed || current);
  }

  function close() {
    flyout(false);
    if ($('.drawer').hidden) return;
    $('.drawer').hidden = true;
    $('.tab').hidden = false;
    Bridge.set('open', false);
    views.get(current)?.hidden?.();
    settle();
  }

  /** The view the game's page calls for, or null: the tab marks it, and an open drawer turns to it. */
  function route(name) {
    routed = views.has(name) ? name : null;
    label();
    if (routed && !$('.drawer').hidden && current !== routed) open(routed);
  }

  /** The time of day, as the views write it. */

  /**
   * The top of a view that reads and works something out: what is being
   * done with a bar of its stages, else what went wrong, else when it was
   * read, beside the button that reads again. `stages` are the stages in
   * order, each [name, words]; `busy` the one under way ({ stage (its name),
   * note }) or null; `again` the button's title; `empty` whether the view
   * has nothing else to show.
   */
  function progress({ stages, busy, error, readAt, again, empty }) {
    const at = busy ? stages.findIndex(([name]) => name === busy.stage) : -1, doing = stages[at]?.[1];
    const status = busy ? `${doing}${busy.note ? ` · ${escapeHtml(busy.note)}` : ''}…` : error ? `<span class="warn">${escapeHtml(error)}</span>` : `Read at ${Figures.time(readAt)}`;
    return `<div class="status"><span role="status">${status}</span>
        <button type="button" class="key" data-refresh ${busy ? 'disabled' : ''} title="${again}">${error && empty ? 'Try again' : '↻'}</button></div>
      ${busy ? `<div class="steps" role="progressbar" aria-valuemin="0" aria-valuemax="${stages.length}" aria-valuenow="${at}" aria-valuetext="${doing}">${
        stages.map((_, i) => i === at ? '<i class="on"><b></b></i>' : `<i${i < at ? ' class="done"' : ''}></i>`).join('')}</div>` : ''}`;
  }

  /** Adds a view. Call before mount(). */
  function add(view) { views.set(view.name, view); }

  /** Adds a switch. Call before mount(). */
  function addSwitch(setting) { switches.set(setting.name, setting); }

  /** Puts an element of the script's own over the page, with the styles it needs. The drawer, at 3, lies over whatever has a lower z-index. After mount(). */
  function over(node, css) {
    const style = document.createElement('style');
    style.textContent = css;
    root.append(style, node);
  }

  /** Whether the open drawer hides an element (`hides`); without one, whether it leaves too little of the page to follow anything on it. */
  function covers(el = null) {
    if (!$ || $('.drawer').hidden) return false;
    return el ? hides($('.drawer').getBoundingClientRect(), el.getBoundingClientRect()) : innerWidth < NARROW;
  }
  /** Whether the box `d` over the box `b` leaves too little of it to read or press: its middle or a quarter of it is under there. */
  function hides(d, b) {
    const x = b.left + b.width / 2, y = b.top + b.height / 2;
    if (x > d.left && x < d.right && y > d.top && y < d.bottom) return true;
    const w = Math.min(b.right, d.right) - Math.max(b.left, d.left), h = Math.min(b.bottom, d.bottom) - Math.max(b.top, d.top);
    return w > 0 && h > 0 && w * h >= b.width * b.height / 4;
  }

  /** Whether an element is the dock itself: what the page finds at a point the tab or the open drawer lies over. */
  function holds(el) { return el === host; }

  return { add, addSwitch, flick, mount, keep, note, route, open, close, over, covers, hides, holds, progress, site: SITE };
})();
