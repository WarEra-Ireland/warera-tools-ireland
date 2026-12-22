/*
 *  THE EXTENSION'S SCRIPT IN THE PAGE'S OWN WORLD (CHROME)
 *  Started before the game's own scripts, as the page starts. It answers the
 *  content script's probes of the game's components (PageProbes), and goes
 *  under the game's fetch (GameData.tap), asking the content script which
 *  answers it wants and handing it their text. It keeps nothing and asks the
 *  game's servers for nothing. How the two talk: PageLink, on the content
 *  script's side.
 */
(() => {
  const PROBE = 'irish-tools:probe', ANSWER = 'irish-tools:answer', WANTS = 'irish-tools:wants', READ = 'irish-tools:read';
  const tell = (type, detail) => document.dispatchEvent(new CustomEvent(type, { detail }));

  // First of all, on the window, so the probe goes no further down the page.
  window.addEventListener(PROBE, e => {
    e.stopImmediatePropagation();
    let reply;
    try {
      const { name, select, args } = JSON.parse(e.detail);
      reply = { data: PageProbes.answer(name, e.target, select, args) };
    } catch (error) {
      reply = { error: String(error?.message || error).slice(0, 200) };
    }
    tell(ANSWER, JSON.stringify(reply));
  }, true);

  GameData.tap(window, fn => fn, {
    // Cancelled by the content script when it wants the answer.
    wants: url => !document.dispatchEvent(new CustomEvent(WANTS, { detail: url, cancelable: true })),
    read: (url, text, sent) => tell(READ, JSON.stringify([url, text, sent ?? null])),
  });
})();
