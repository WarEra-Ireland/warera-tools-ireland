/*
 *  THE EXTENSION, AS THE TOOLS SEE IT
 *  Requests, settings and the page's window. The game's page may only reach
 *  its own hosts, so the tools' requests go through the extension's frame,
 *  which the page's rules don't bind. The `fetch` declared under this
 *  module stands in for the page's in everything bundled after it. Settings
 *  are kept with the extension too, out of the game's own storage.
 *
 *  The build gives EXTENSION (FrameLink): { name, request(url, init),
 *  get(name, fallback), set(name, value), note(), report() }. In Chrome it
 *  also gives PAGE_LINK (PageLink): the extension's script in the page's
 *  own world, which reads the game's components and listens to its fetch
 *  for the script, since a Chrome content script can see neither.
 */
const Bridge = (() => {
  const extension = EXTENSION;

  // fetch(url, { method, headers, body, signal }), answered with a Response.
  const request = (url, init = {}) => extension.request(url, init);

  function get(name, fallback) {
    try { return extension.get(name, fallback); } catch { return fallback; }
  }
  function set(name, value) {
    try { extension.set(name, value); } catch { /* not kept */ }
  }

  // The page's own window, and how to hand it a function. The script runs
  // apart from the page. Firefox shows it the page's window behind
  // wrappedJSObject, and the page can only call a function handed over with
  // exportFunction: one put there as it is would break the game. Chrome
  // gives neither, so `handOver` is null there, and the page is read
  // through PAGE_LINK.
  const page = window.wrappedJSObject || window;
  const handOver = typeof exportFunction === 'function' ? (fn) => exportFunction(fn, page) : null;
  // Where the page's world is read for the script: by the extension's script there (Chrome), or here.
  const pageLink = typeof PAGE_LINK === 'object' && PAGE_LINK ? PAGE_LINK : null;
  // How to go under the page's fetch (GameData.listen), or null when there is no way to.
  const tap = pageLink ? pageLink.tap : handOver ? (hooks) => GameData.tap(page, handOver, hooks) : null;

  return { request, get, set, extension, handOver, pageLink, tap };
})();
const fetch = Bridge.request;
