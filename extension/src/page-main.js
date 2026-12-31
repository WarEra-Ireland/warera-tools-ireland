/*
 *  THE EXTENSION'S SCRIPT IN THE PAGE'S OWN WORLD
 *  Started before the game's own scripts, as the page starts. It answers the
 *  content script's probes of the game's components (PageProbes), says when
 *  React has changed the page (ReactUpdates), goes under the game's fetch
 *  (GameData.tap) and follows the game's own copy of its data (LiveData),
 *  asking the content script which answers it wants and handing it their
 *  text. It asks the game's servers for nothing. How the two talk:
 *  PAGE_LINK, on the content script's side.
 *
 *  Firefox starts an updated extension's scripts in the pages already open,
 *  and what the version before it put in the page's own world stays there:
 *  so each of these stops the one before it (NEWER), and the newest answers.
 *  Chrome starts nothing in open pages: those keep the old version, or have
 *  none, until they are loaded again.
 */
(() => {
  const PROBE = 'irish-tools:probe', ANSWER = 'irish-tools:answer', WANTS = 'irish-tools:wants', READ = 'irish-tools:read', NEWER = 'irish-tools:newer', CHANGED = 'irish-tools:changed',
    FOLLOW = 'irish-tools:follow', WANTED = 'irish-tools:wanted', DATA = 'irish-tools:data', COVERS = 'irish-tools:covers';
  const tell = (type, detail) => document.dispatchEvent(new CustomEvent(type, { detail }));
  tell(NEWER);
  const stopped = new AbortController();
  document.addEventListener(NEWER, () => stopped.abort(), { once: true });

  // Says something to the content script that it can answer yes to, by cancelling it.
  const cancelled = (type, detail) => !document.dispatchEvent(new CustomEvent(type, { detail, cancelable: true }));

  // Within React's update, so what the content script does about it is done before the browser draws.
  const updates = ReactUpdates.listen(window, () => { PageProbes.drew(document); tell(CHANGED); live.drew(); });
  const live = LiveData.follow(window, {
    roots: updates.roots, root: () => PageProbes.root(document), readable: GameData.mayRead,
    wants: (name, input) => cancelled(WANTED, JSON.stringify([name, input])),
    tell: text => !cancelled(DATA, text),
    covers: names => tell(COVERS, JSON.stringify(names)),
  });
  document.addEventListener(FOLLOW, live.start, { signal: stopped.signal });
  stopped.signal.addEventListener('abort', () => { updates.stop(); live.stop(); });

  // First of all, on the window, so the probe goes no further down the page.
  window.addEventListener(PROBE, e => {
    e.stopImmediatePropagation();
    let reply;
    try {
      const { name, select, args } = JSON.parse(e.detail);
      reply = { data: name === 'updates' ? { ...updates.report(), drawn: PageProbes.drawn(document) } : name === 'live' ? live.report() : PageProbes.answer(name, e.target, select, args) };
    } catch (error) {
      reply = { error: String(error?.message || error).slice(0, 200) };
    }
    tell(ANSWER, JSON.stringify(reply));
  }, { capture: true, signal: stopped.signal });

  GameData.tap(window, {
    // Cancelled by the content script when it wants the answer.
    wants: url => {
      if (stopped.signal.aborted || !cancelled(WANTS, url)) return false;
      live.asked(GameData.proceduresOf(url) || []);
      return true;
    },
    read: (url, text, sent) => tell(READ, JSON.stringify([url, text, sent])),
  });
})();
