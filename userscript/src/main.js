/*
 *  START
 *  Listens to the game's data from the first moment, then mounts the dock
 *  once the page has a body. The game changes pages without loading a new
 *  document, so its address is watched: each page names the view that
 *  belongs beside it. The player's bars can be on any page, and are marked
 *  wherever they are.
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

  // Without a way to hand the page a function there is no listening: a
  // function of the script's put on the page as it is would break the game.
  if (Bridge.tap) GameData.listen(Bridge.tap);
  // Every tool has said what it wants by now: what the extension held while it read its settings is taken.
  GameData.settle();

  // The page is followed every half second.
  function mount() {
    Dock.add(LootView);
    Dock.add(TrainingView);
    Dock.add(FightingView);
    Dock.add(DiagnosticsView);
    Dock.mount();
    Guide.mount();
    // The page and its view as last followed: the view can change on the
    // same page, once the game has loaded who the player is.
    let followed = null;
    const follow = () => {
      Dock.keep();
      Dock.note(Bridge.extension.note());
      const view = viewFor(location.pathname), now = `${location.pathname} ${view}`;
      LootView.beside(view === 'loot');
      BarMarks.keep();
      HireMarks.keep();
      TrainMarks.keep();
      Guide.keep();
      BattleIntel.keep();
      if (now === followed) return;
      followed = now;
      Dock.route(view);
    };
    follow();
    setInterval(follow, 500);
    window.addEventListener('popstate', follow);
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
