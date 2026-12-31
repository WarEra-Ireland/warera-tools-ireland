/*
 *  THE EXTENSION, AS THE TOOLS SEE IT
 *  Requests and settings. The game's page may only reach its own hosts, so
 *  the tools' requests go through the extension's frame, which the page's
 *  rules don't bind. The `fetch` declared under this module stands in for
 *  the page's in everything bundled after it. Settings are kept with the
 *  extension too, out of the game's own storage.
 *
 *  The build gives EXTENSION (FrameLink): { name, request(url, init),
 *  get(name, fallback), set(name, value), note(), onNote(fn), report() }, and
 *  PAGE_LINK:
 *  the extension's script in the page's own world, which reads the game's
 *  components (PageProbes) and listens to its fetch (GameData) for the tools.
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

  return { request, get, set, extension };
})();
const fetch = Bridge.request;
