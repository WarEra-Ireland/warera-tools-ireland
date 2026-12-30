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
  const VALID = new Set([
    'home', 'community', 'gov', 'mu', 'donation-draw',
    'advisor', 'clockin', 'softcap', 'products', 'training', 'wealth', 'battle-orders',
    'fighting-build', 'dashboard', 'roster', 'lend-token',
  ]);
  const LANDING = new Set(['dashboard', 'home', 'community', 'gov']);
  const DEFAULT_VIEW = 'dashboard';
  const views = document.querySelectorAll('.view');
  const $backLink = document.querySelector('.back-link');
  const $tabs = document.getElementById('tabs');
  const tools = {
    home: ToolkitShell,
    community: null,
    gov: null,
    mu: MUTool,
    advisor: AdvisorTool,
    clockin: ClockInTool,
    softcap: GearSoftcapTool,
    products: ProductPickerTool,
    training: EmployeeTrainingTool,
    'fighting-build': FightingBuildTool,
    wealth: WealthMonitorTool,
    'donation-draw': DonationDrawTool,
    'battle-orders': BattleOrdersGate,
    dashboard: DashboardTool,
    roster: RosterTool,
    'lend-token': TokenPoolPage,
  };

  function parseRoute(hash = location.hash) {
    const raw = hash.replace(/^#/, '');
    const qIdx = raw.indexOf('?');
    const view = (qIdx >= 0 ? raw.slice(0, qIdx) : raw) || DEFAULT_VIEW;
    const queryStr = qIdx >= 0 ? raw.slice(qIdx + 1) : '';
    return { view, params: new URLSearchParams(queryStr) };
  }

  // Tools rewrite their own hash with replaceState once a load resolves. Now
  // that opening a tool starts a load, one can finish after the user has moved
  // on, so drop a rewrite that names a different view than the one showing.
  const nativeReplaceState = history.replaceState.bind(history);
  history.replaceState = function (state, title, url) {
    if (url != null) {
      const target = parseRoute(new URL(url, location.href).hash).view;
      if (VALID.has(target) && target !== parseRoute().view) return;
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

  function setView(name, { params = new URLSearchParams() } = {}) {
    // The toolkit's tools each keep their own route but show inside the
    // #home shell, which is told which one to open.
    if (ToolkitShell.supports(name)) {
      params = new URLSearchParams(params);
      params.set('tool', name);
      name = 'home';
    }
    if (!VALID.has(name)) name = DEFAULT_VIEW;
    setTrpcCache(name === 'dashboard' || name === 'home');
    views.forEach(v => v.classList.toggle('active', v.dataset.view === name));

    // Tab bar on the two landing pages, back-link inside tools.
    const isLanding = LANDING.has(name);
    $backLink.hidden = isLanding;
    $backLink.setAttribute('href',
      name === 'battle-orders' ? '#gov' : name === 'donation-draw' ? '#home' : '#dashboard');
    if ($tabs) {
      $tabs.hidden = !isLanding;
      $tabs.querySelectorAll('.tab').forEach(t =>
        t.classList.toggle('active', t.dataset.tab === name));
    }

    const tool = tools[name];
    if (tool && typeof tool.activate === 'function') {
      const activate = () => {
        try { tool.activate(params); }
        catch (e) { console.error(`Failed to activate ${name}:`, e); }
      };
      const token = ++activation;
      if (!MODEL_VIEWS.has(name)) activate();
      else EmployeeModel.ready.then(() => { if (token === activation) activate(); },
        () => { if (token === activation) modelFailed(name); });
    }
  }

  // Tools that call the employee model (js/employee-model.js) on the main
  // thread activate once it is ready: the .wasm loads after the router runs.
  // Only the latest navigation activates, so a quick switch away and back
  // doesn't activate twice.
  const MODEL_VIEWS = new Set(['training', 'products', 'fighting-build', 'sp-advisor']);
  let activation = 0;
  function modelFailed(name) {
    const view = document.querySelector(`.view[data-view="${name}"]`);
    if (!view || view.querySelector('.model-error')) return;
    const note = document.createElement('p');
    note.className = 'status error model-error';
    note.setAttribute('role', 'alert');
    note.textContent = "Couldn't load the employee model. Reload the page to try again.";
    view.prepend(note);
  }

  // The active player (the most recent in RecentPlayers) rides along into
  // any view that takes a player but was opened without ?u=, so every tool
  // shows the same player. Removing the active player leaves none active.
  const PLAYER_VIEWS = new Set([
    'dashboard', 'home', 'advisor', 'clockin', 'softcap', 'products', 'training',
    'wealth', 'fighting-build', 'sp-advisor', 'battle-loot',
  ]);
  function withActivePlayer(r) {
    if (!PLAYER_VIEWS.has(r.view) || r.params.get('u')) return;
    if (new URLSearchParams(location.search).get('u')) return;   // tools read ?u= before the hash too
    const u = RecentPlayers.active();
    if (!u) return;
    r.params.set('u', u);
    writeHash(r.view, r.params);
  }

  // Tools that changed their address: old links move to the new one.
  const RENAMED = { scrap: 'loot', 'buddy-finder': 'clockin' };

  // #home?tool=<tool> was each toolkit tool's URL before they had their own;
  // old links move to the tool's own route.
  function upgradeLegacy(r) {
    if (RENAMED[r.view]) {
      r.view = RENAMED[r.view];
      const qs = r.params.toString();
      nativeReplaceState(null, '', `${location.pathname}${location.search}#${r.view}${qs ? `?${qs}` : ''}`);
    }
    const requested = r.view === 'home' ? r.params.get('tool') : null;
    const tool = RENAMED[requested] || requested;
    if (!tool || !ToolkitShell.supports(tool)) return;
    r.view = tool;
    r.params.delete('tool');
    const qs = r.params.toString();
    nativeReplaceState(null, '', `${location.pathname}${location.search}#${tool}${qs ? `?${qs}` : ''}`);
  }

  window.addEventListener('hashchange', () => {
    if (hoistProxy({ reload: true })) return;
    const r = parseRoute();
    upgradeLegacy(r);
    withActivePlayer(r);
    setView(r.view, { params: r.params });
  });

  hoistProxy({ reload: false });

  const initial = parseRoute();
  upgradeLegacy(initial);
  withActivePlayer(initial);
  setView(initial.view, { params: initial.params });
})();
