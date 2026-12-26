/*
 *  --- View router ---
 *  Hash-based routing so views are deep-linkable.
 *    #home                Tools tab: the toolkit's landing
 *    #community           Community (external) tools landing
 *    #mu                  Military Units of Ireland (no player given)
 *    #mu?u=Name           Military Units of Name's country
 *    #mu?filter=open      MU tool with the "Has slots" filter applied
 *    #advisor             Migration Advisor (empty)
 *    #advisor?u=Name      Migration Advisor auto-running for "Name"
 *    #clockin             Managers (empty)
 *    #clockin?u=Name      Managers auto-running for "Name"
 *    #clockin?tab=companies  Managers with the Companies tab open
 *    #training            Employee Training card guide (no username)
 *    #loot                Loot Advisor (no username)
 *    #loot?mode=buy       Loot Advisor for buying in (mode=own: for loot held)
 *    #battle-loot         Battle Loot Finder (empty)
 *    #battle-loot?u=Name  Battle Loot Finder auto-running for "Name"
 *    #lend-token          Lend the tools an API token (linked from the footer)
 *
 *  Params live inside the hash (after a literal '?') so the whole route
 *  is portable as one fragment and survives static hosting that doesn't
 *  rewrite query strings.
 *
 *  Tabs: the landing views (dashboard, home, community, gov) show the tab
 *  bar and hide the back-link. A tool view hides the tabs and shows the
 *  back-link: Battle Orders returns to #gov, the Donation Draw to the
 *  Tools tab (#home) and any other view to #dashboard. The toolkit's
 *  tools show inside #home and use its switcher instead.
 *
 *  Idempotency: activate(params) runs every time a view becomes active,
 *  not just on first mount. Tools handle being called repeatedly: MU
 *  and the advisor only re-run if the username changed. This is what makes hash edits like #advisor to #advisor?u=Name
 *  pick up the new param without a full reload, and what Back and Forward
 *  rely on: they activate the tool with the params of the entry they reach.
 *  So what a tool opens (a tab, a detail, another player) is written with
 *  writeHash(…, { push: true }), and activate() must show it from the params
 *  alone. Rewrites that aren't a step of the player's never push.
 *
 *  Navigation: the tabs sit in the header. Within the Tools tab, users
 *  click into tools via the cards; the brand title returns to the
 *  Dashboard. The Community tab is a directory of external
 *  links that open in a new tab — it registers no tool.
 */
(() => {
  const LANDING = new Set(['dashboard', 'home', 'community', 'gov']);
  const DEFAULT_VIEW = 'dashboard';
  const views = document.querySelectorAll('.view');
  const $backLink = document.querySelector('.back-link');
  const $tabs = document.getElementById('tabs');
  // Named when opened: a tool's scripts may load after this one.
  const tools = {
    home: () => ToolkitShell,
    community: null,
    gov: null,
    'donation-draw': () => DonationDrawTool,
    'battle-orders': () => BattleOrdersGate,
    dashboard: () => DashboardTool,
    'lend-token': () => TokenPoolPage,
  };
  // The toolkit's own tools (Managers, Military Units, …) are in its list.
  const isView = name => Object.hasOwn(tools, name) || ToolkitShell.supports(name);

  function parseRoute(hash = location.hash) {
    const raw = hash.replace(/^#/, '');
    const qIdx = raw.indexOf('?');
    const view = (qIdx >= 0 ? raw.slice(0, qIdx) : raw) || DEFAULT_VIEW;
    const queryStr = qIdx >= 0 ? raw.slice(qIdx + 1) : '';
    return { view, params: new URLSearchParams(queryStr) };
  }

  // Tools rewrite their own hash with replaceState once a load resolves. A
  // load can finish after the user has moved on, so drop a rewrite that names
  // a different view than the one showing.
  const nativeReplaceState = history.replaceState.bind(history);
  history.replaceState = function (state, title, url) {
    if (url != null) {
      const target = parseRoute(new URL(url, location.href).hash).view;
      if (isView(target) && target !== parseRoute().view) return;
    }
    return nativeReplaceState(state, title, url);
  };

  // ?proxy= picks the Worker (shared.js) and must outlive every hash
  // rewrite, so it lives in front of the '#', which rewrites keep. A hash
  // ?proxy= is moved there; on a later hash edit the page reloads, because
  // shared.js only reads it at load.
  function hoistProxy({ reload }) {
    const route = parseRoute();
    const proxy = route.params.get('proxy');
    if (proxy == null) return false;
    route.params.delete('proxy');
    const search = new URLSearchParams(location.search);
    search.set('proxy', proxy);
    const queryStr = route.params.toString();
    // ':' and '/' are legal in a query, so leave the URL readable.
    const readable = search.toString().replace(/%3A/gi, ':').replace(/%2F/gi, '/');
    const url = `${location.pathname}?${readable}#${route.view}${queryStr ? `?${queryStr}` : ''}`;
    if (reload) location.replace(url);
    else nativeReplaceState(null, '', url);
    return reload;
  }

  // --- The tools' scripts ---
  // index.html lists them without loading them: each tag names the views that
  // use it. The open view's load first and the rest straight after, a tool at
  // a time in the order of the tags, so that one the player asks for meanwhile
  // comes next. A script that didn't load is asked for again when a view that
  // uses it is opened, and when the browser is back online. One that ran never
  // is: a page can't run a script of ours twice.
  const scripts = [...document.querySelectorAll('script[data-views]')].map(tag => ({ tag, views: tag.dataset.views.split(' '), state: 'waiting' }));
  let needed = [];   // the scripts of the view asked for last
  const some = (state, list = scripts) => list.some(script => script.state === state);
  function loadScripts(list) {
    for (const script of list.filter(({ state }) => state === 'waiting')) {
      const tag = document.createElement('script');
      tag.async = false;   // they run in the order they are added
      tag.dataset.views = script.tag.dataset.views;
      tag.src = script.tag.getAttribute('src');
      const settled = state => () => {
        if (script.state === 'loading') script.state = state;
        opening?.();
        loadRest();
      };
      tag.onload = settled('ran');
      tag.onerror = settled('failed');
      script.state = 'loading';
      script.tag.replaceWith(tag);
      script.tag = tag;
    }
  }
  // One that stopped as it ran, for want of a script that didn't load.
  window.addEventListener('error', ({ filename }) => {
    const script = filename && scripts.find(({ tag, state }) => state === 'loading' && tag.src === filename);
    if (script) script.state = 'broken';
  });
  const retry = list => { for (const script of list) if (script.state === 'failed') script.state = 'waiting'; };
  // Once nothing the player waits for is on its way, the employee model
  // included when the open view uses it.
  async function loadRest() {
    if (some('waiting') && needed.some(({ tag }) => tag.src.includes('js/employee-model.js')) && typeof EmployeeModel !== 'undefined') await EmployeeModel.ready.catch(() => {});
    if (some('loading')) return;
    const next = scripts.find(({ state }) => state === 'waiting');
    if (next) return loadScripts(scripts.filter(({ views }) => views.includes(next.views[0])));
    // A tool hears that the player leaves it before the next view opens, so
    // the tools' own listeners go first.
    window.removeEventListener('hashchange', navigate);
    window.addEventListener('hashchange', navigate);
  }

  // Opens a view once its scripts have run: at once when they have. Only the
  // latest navigation opens; what is on screen stays until then.
  let opening = null, reopen = null;   // reopen: tries again to open the view that couldn't be
  function setView(name, options) {
    if (!isView(name)) name = DEFAULT_VIEW;
    reopen = null;
    needed = scripts.filter(({ views }) => views.includes(name));
    retry(needed);
    loadScripts(needed);
    const list = needed, open = opening = () => {
      if (some('loading', list)) return;
      opening = null;
      if (some('broken', list)) return scriptsNote("Couldn't load this tool. Reload the page to open it.", 'Reload', () => location.reload());
      if (some('failed', list)) {
        reopen = () => setView(name, options);
        return scriptsNote("Couldn't load this tool. Check your connection.", 'Try again', reopen);
      }
      scriptsNote('');
      showView(name, options);
    };
    open();
    if (opening) setTimeout(() => { if (opening === open) scriptsNote('Loading this tool…'); }, 300);
    loadRest();
  }
  window.addEventListener('online', () => {
    retry(scripts);
    if (reopen) reopen(); else loadRest();
  });
  // Above what is on screen.
  let $note = null;
  function scriptsNote(text, action, act) {
    $note?.remove();
    $note = null;
    if (!text) return;
    $note = document.createElement('p');
    $note.className = action ? 'status error' : 'status';
    $note.setAttribute('role', action ? 'alert' : 'status');
    $note.textContent = text;
    if (action) {
      const $button = document.createElement('button');
      $button.type = 'button';
      $button.textContent = action;
      $button.onclick = act;
      $note.append(' ', $button);
    }
    document.querySelector('header').after($note);
  }

  function showView(name, { params }) {
    // The toolkit's tools each keep their own route but show inside the
    // #home shell, which is told which one to open.
    if (ToolkitShell.supports(name)) {
      params = new URLSearchParams(params);
      params.set('tool', name);
      name = 'home';
    }
    setTrpcCache(name === 'dashboard' || name === 'home');
    views.forEach(v => v.classList.toggle('active', v.dataset.view === name));

    // Tab bar on the landing pages, back-link inside tools.
    const isLanding = LANDING.has(name);
    $backLink.hidden = isLanding;
    $backLink.setAttribute('href',
      name === 'battle-orders' ? '#gov' : name === 'donation-draw' ? '#home' : '#dashboard');
    $tabs.hidden = !isLanding;
    $tabs.querySelectorAll('.tab').forEach(t =>
      t.classList.toggle('active', t.dataset.tab === name));

    const tool = tools[name]?.();
    if (tool) {
      try { tool.activate(params); }
      catch (e) { console.error(`Failed to activate ${name}:`, e); }
    }
  }

  // The active player (the most recent in RecentPlayers) rides along into
  // any view that takes a player but was opened without ?u=, so every tool
  // shows the same player. Removing the active player leaves none active.
  // A ?u= in front of the hash names the player for the first such view.
  let named = new URLSearchParams(location.search).get('u');
  function withActivePlayer(r) {
    if (r.view !== 'dashboard' && r.view !== 'home' && !ToolkitShell.needsName(r.view)) return;
    const u = named || RecentPlayers.active();
    named = null;
    if (!u || r.params.get('u')) return;
    r.params.set('u', u);
    writeHash(r.view, r.params);
  }

  // Tools that changed their address: old links move to the new one.
  const RENAMED = { 'buddy-finder': 'clockin' };

  // #home?tool=<tool> was each toolkit tool's URL before they had their own;
  // old links move to the tool's own route.
  function upgradeLegacy(r) {
    const asked = r.view === 'home' ? r.params.get('tool') : r.view;
    const tool = RENAMED[asked] || asked;
    if (tool === r.view || !ToolkitShell.supports(tool)) return;
    r.view = tool;
    r.params.delete('tool');
    const qs = r.params.toString();
    nativeReplaceState(null, '', `${location.pathname}${location.search}#${tool}${qs ? `?${qs}` : ''}`);
  }

  function navigate() {
    if (hoistProxy({ reload: true })) return;
    const r = parseRoute();
    upgradeLegacy(r);
    withActivePlayer(r);
    setView(r.view, { params: r.params });
  }
  window.addEventListener('hashchange', navigate);

  hoistProxy({ reload: false });

  const initial = parseRoute();
  upgradeLegacy(initial);
  withActivePlayer(initial);
  setView(initial.view, { params: initial.params });
})();
