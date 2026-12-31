/*
 *  START
 *  Takes the game's first answers, then mounts the dock once the page has a
 *  body. The game changes pages without loading a new
 *  document, so its address is looked at with each of React's updates: each
 *  page names the view that belongs beside it. The player's bars can be on
 *  any page, and are marked wherever they are.
 */
(() => {
  // The game's pages and the view for each. A page can carry a player's id
  // in its address: a view of the player's own things belongs beside their
  // own page only, so the id has to be theirs.
  const ROUTES = [
    [/^\/(?:user|me)(?:\/([^/]+))?\/inventory\/?$/, 'loot'],
    // The player's companies: the list, one company, and the list on their own profile.
    [/^\/companies\/?$/, 'training'],
    [/^\/company\/[^/]+\/?$/, 'training'],
    [/^\/(?:user|me)(?:\/([^/]+))?\/companies\/?$/, 'training'],
    // Where a build is changed or fought with: the player's skills and profile, the battles, and the equipment market.
    [/^\/(?:user|me)(?:\/([^/]+))?\/skills\/?$/, 'fighting'],
    [/^\/me\/?$/, 'fighting'],
    [/^\/user\/([^/]+)\/?$/, 'fighting'],
    [/^\/battles?(?:\/.*)?$/, 'fighting'],
    [/^\/market\/equipments\/?$/, 'fighting'],
  ];
  function viewFor(path) {
    for (const [page, view] of ROUTES) {
      const at = page.exec(path);
      if (at) return !at[1] || at[1] === Player.me()?._id ? view : null;
    }
    return null;
  }

  // Every tool has said what it wants by now: what the extension held while it read its settings is taken.
  GameData.settle();
  GameData.follow(PAGE_LINK.follow);

  // The page is followed as React updates it, as its address or its player changes, and every NET ms for what none of these told
  // of; every BLIND ms where React's updates aren't heard. The marks on it follow its updates by themselves (LiveMarks).
  const NET = 5000, BLIND = 500;
  function mount() {
    Dock.add(LootView);
    Dock.add(TrainingView);
    Dock.add(FightingView);
    Dock.add(DiagnosticsView);
    Dock.addSwitch(PillCheck.setting);
    Dock.mount();
    Guide.mount();
    PillCheck.mount();
    // The page and its view as last followed: the view can change on the
    // same page, once the game has loaded who the player is.
    let path = null, followed = null, soon = null;
    // The extension's own note goes first.
    const note = () => Dock.note(Bridge.extension.note() || GameWindows.note());
    const beside = () => { path = location.pathname; LootView.beside(viewFor(path) === 'loot'); };
    const follow = () => {
      clearTimeout(soon);
      soon = null;
      Dock.keep();
      note();
      beside();
      Guide.keep();
      BattleIntel.keep();
      const view = viewFor(path), now = `${path} ${view}`;
      if (now === followed) return;
      followed = now;
      Dock.route(view);
    };
    // Once what is running now, the game's drawing say, is done.
    const later = () => { soon ??= setTimeout(follow, 0); };
    // Before the marks: those on the inventory's tiles go by the page.
    PAGE_LINK.onUpdate(() => {
      Dock.keep();
      if (location.pathname === path) return;
      beside();
      later();
    });
    Bridge.extension.onNote(note);
    GameWindows.onNote(note);
    window.addEventListener('popstate', later);
    Player.onGate(later);
    // A hit or a meal changes the player, and not who that is.
    const who = () => { const me = Player.me(); return me && [me._id, me.country, me.mu].join(); };
    let was = who();
    GameData.onChange(names => { if (names.includes('user.getMe') && who() !== was) { was = who(); later(); } });
    const net = () => {
      setTimeout(net, PAGE_LINK.hears() ? NET : BLIND);
      follow();
    };
    net();
    LiveMarks.start();
  }
  // Mounting can happen long after the script was set up, so its own failure is shown too.
  const start = () => {
    try { mount(); } catch (error) { startFailed(error); }
    setTimeout(() => startNote(drawn()), 1500);
  };

  // Where the tab ended up, for a start that is being watched: its box, the
  // window's size, how the page's root is laid out, and the topmost thing
  // drawn at the tab's middle (the dock itself, unless something covers it).
  function drawn() {
    try {
      const host = document.querySelector('#irish-tools'), tab = host?.shadowRoot?.querySelector('.tab');
      if (!tab) return `no tab · dock ${host ? 'on the page' : 'not on the page'}`;
      const box = tab.getBoundingClientRect(), n = Math.round, on = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      const side = tab.dataset.side;
      const laid = (el) => { const s = getComputedStyle(el); return `${s.position}, overflow ${s.overflow}, transform ${s.transform}, zoom ${s.zoom || 'none'}`; };
      return [`tab on the ${side} at ${n(box.left)},${n(box.top)} size ${n(box.width)}×${n(box.height)}, shown ${!tab.hidden}`,
        `window ${innerWidth}×${innerHeight}, seen ${n(visualViewport?.width)}×${n(visualViewport?.height)} at scale ${visualViewport?.scale}`,
        `dock in ${host.parentElement?.localName}, ${n(host.getBoundingClientRect().left)},${n(host.getBoundingClientRect().top)}`,
        `topmost there: ${on === host ? 'the dock' : on ? `${on.localName}.${[...on.classList].slice(0, 2).join('.')} (${getComputedStyle(on).position}, z ${getComputedStyle(on).zIndex})` : 'nothing'}`,
        `html: ${laid(document.documentElement)}`, `body: ${laid(document.body)}`].join('\n');
    } catch (error) {
      return `could not look: ${error?.message || error}`;
    }
  }
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
