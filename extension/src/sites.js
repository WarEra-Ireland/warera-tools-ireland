// Where the game's pages are and where the tools' server is, as the
// manifest says: the content script's matches, and the host permissions.
// For the extension's own pages (frame.js, options.js, background.js).
const Sites = (() => {
  const ext = globalThis.browser || globalThis.chrome;
  const manifest = ext.runtime.getManifest();
  const game = [...new Set(manifest.content_scripts.flatMap(c => c.matches))];
  const server = manifest.host_permissions;

  // Whether `url` is one a match pattern (scheme://host/path) covers.
  function covers(pattern, url) {
    const m = /^(\*|https?):\/\/(\*|\*\.[^/]+|[^/*]+)(\/.*)$/.exec(pattern);
    let u;
    try { u = new URL(url); } catch { return false; }
    if (!m) return false;
    const [, scheme, host, path] = m, at = u.protocol.slice(0, -1);
    if (scheme === '*' ? at !== 'http' && at !== 'https' : at !== scheme) return false;
    if (host !== '*' && !(host.startsWith('*.') ? u.hostname === host.slice(2) || u.hostname.endsWith(host.slice(1)) : u.hostname === host)) return false;
    const plain = path.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp(`^${plain}$`).test(u.pathname + u.search);
  }

  // Whether Firefox lets the extension on each: { game, server }.
  async function granted() {
    const has = origins => ext.permissions.contains({ origins }).catch(() => false);
    const [g, s] = await Promise.all([has(game), has(server)]);
    return { game: g, server: s };
  }

  return { game, server, covers, granted };
})();
