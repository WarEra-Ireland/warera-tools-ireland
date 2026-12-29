// The extension's own page (its toolbar button, and its options): whether
// it is allowed on the game's pages, to reach the tools' server and on the
// tools' website, and a way to allow it. Firefox may hold these back until asked, and on a phone
// shows no sign that they are waiting; in Chrome the player can take them
// back in the extension's details.
(() => {
  const ext = globalThis.browser || globalThis.chrome;
  const SITES = [
    { name: "The game's pages", origins: Sites.game },
    { name: "The tools' server", origins: Sites.server },
    { name: "The tools' website", origins: Sites.website },
  ];
  const list = document.getElementById('sites'), allow = document.getElementById('allow'), done = document.getElementById('done');

  async function show() {
    const { game, server, website } = await Sites.granted(), states = [game, server, website];
    list.replaceChildren(...SITES.map((s, i) => {
      const li = document.createElement('li'), name = document.createElement('b'), state = document.createElement('span');
      name.textContent = s.name;
      state.textContent = states[i] ? 'allowed' : 'not yet';
      if (states[i]) state.dataset.yes = '';
      li.append(name, state);
      return li;
    }));
    const all = states.every(Boolean);
    allow.hidden = all;
    done.hidden = !all;
  }

  // Asked straight from the press: Firefox allows the question only then.
  allow.addEventListener('click', () => {
    ext.permissions.request({ origins: SITES.flatMap(s => s.origins) }).then(show, show);
  });
  ext.permissions.onAdded.addListener(show);
  ext.permissions.onRemoved.addListener(show);
  show();
})();
