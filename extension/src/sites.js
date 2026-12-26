// Where the game's pages are and where the tools' server is, as the
// manifest says: the content script's matches, and the host permissions.
// For the extension's own pages (frame.js, options.js, background.js).
const Sites = (() => {
  const ext = globalThis.browser || globalThis.chrome;
  const manifest = ext.runtime.getManifest();
  const game = [...new Set(manifest.content_scripts.flatMap(c => c.matches))];
  const server = manifest.host_permissions;

  // Whether `url` is on the site of a match pattern, each here scheme://host/*.
  function covers(pattern, url) {
    try {
      const site = new URL(pattern), at = new URL(url);
      return at.protocol === site.protocol && at.hostname === site.hostname;
    } catch { return false; }
  }

  // Whether the browser lets the extension on each: { game, server }.
  async function granted() {
    const has = origins => ext.permissions.contains({ origins }).catch(() => false);
    const [g, s] = await Promise.all([has(game), has(server)]);
    return { game: g, server: s };
  }

  return { game, server, covers, granted };
})();
