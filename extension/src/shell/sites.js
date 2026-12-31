// Where the game's pages, the tools' server and the tools' website are, as
// the manifest says: the content scripts' matches, and the host permissions.
// For the extension's own pages (frame.js, options.js, background.js).
const Sites = (() => {
  const ext = globalThis.browser || globalThis.chrome;
  const manifest = ext.runtime.getManifest();
  // Firefox gives a script's whole address there, Chrome its name.
  const pagesOf = script => manifest.content_scripts.find(c => c.js.some(file => file.endsWith(script))).matches;
  const game = pagesOf('content.js'), website = pagesOf('site-link.js');
  const server = manifest.host_permissions;

  // Whether `url` is on the site of a match pattern, each here scheme://host/*.
  function covers(pattern, url) {
    try {
      const site = new URL(pattern), at = new URL(url);
      return at.protocol === site.protocol && at.hostname === site.hostname;
    } catch { return false; }
  }

  // Whether the browser lets the extension on each: { game, server, website }.
  async function granted() {
    const has = origins => ext.permissions.contains({ origins }).catch(() => false);
    const [g, s, w] = await Promise.all([has(game), has(server), has(website)]);
    return { game: g, server: s, website: w };
  }

  return { game, server, website, covers, granted };
})();
