/*
 *  KEPT FILES
 *  Keeps the site's scripts, styles and employee model in the browser until
 *  their contents change, for the service worker to answer with. Only the
 *  deployed site loads this, a few seconds after the page has: the deploy adds
 *  its tag and fills in FILES.
 *
 *  FILES is this release's list: each address with its tag, and the sha256 of
 *  the contents. A file is kept once the page has loaded it, from the
 *  browser's own cache (nothing is downloaded for this), and only if its
 *  contents are the listed ones. Everything else kept goes, so at most one
 *  release is held.
 */
(() => {
  const FILES = {};
  const KEPT = 'site-files';
  const ROOM = 50e6;   // bytes the browser must still allow the site, so that this never crowds out what the tools save
  const PAUSE = 2000;  // ms without another file before a look

  if (!navigator.serviceWorker || !window.caches || !window.crypto?.subtle) return;
  const base = new URL('.', location.href).href;
  const tagsIn = address => [...address.matchAll(/[?&]\w+=([^&]*)/g)].map(m => m[1]);
  const listed = new Set(Object.keys(FILES).flatMap(tagsIn));
  // The listed sha256 of a full address, if it is one of this release's. The
  // planner worker's carries its scripts' tags after its own: they count too.
  function shaOf(url) {
    if (!url.startsWith(base)) return undefined;
    const address = url.slice(base.length);
    return tagsIn(address).every(tag => listed.has(tag)) ? FILES[address.split('&')[0]] : undefined;
  }
  const shaOfBytes = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');

  const loaded = new Set();   // this release's addresses the page has asked for
  async function look() {
    const cache = await caches.open(KEPT), kept = new Set();
    for (const { url } of await cache.keys()) {
      const sha = shaOf(url);
      const bytes = sha && await cache.match(url).then(r => r.arrayBuffer()).catch(() => null);
      if (bytes && await shaOfBytes(bytes) === sha) kept.add(url);
      else await cache.delete(url);
    }
    // The page isn't told what a ?w= worker loads: its scripts carry its tag.
    const workers = new Set([...loaded].map(url => /[?]w=.*/.exec(url)?.[0]));
    const wanted = [...loaded, ...Object.keys(FILES).filter(address => workers.has(/[?]w=.*/.exec(address)?.[0] ?? '')).map(address => base + address)];
    const { quota = Infinity, usage = 0 } = await navigator.storage?.estimate?.() || {};
    for (const url of new Set(wanted)) {
      if (kept.has(url) || quota - usage < ROOM) continue;
      const response = await fetch(url, { cache: 'only-if-cached', mode: 'same-origin' }).catch(() => null);
      if (!response?.ok) continue;
      const bytes = await response.arrayBuffer().catch(() => null);
      if (!bytes || await shaOfBytes(bytes) !== shaOf(url)) continue;
      await cache.put(url, new Response(bytes, { headers: { 'Content-Type': response.headers.get('Content-Type') || '' } }));
      kept.add(url);
    }
    if (kept.size) await navigator.serviceWorker.register('sw.js');
  }

  let timer, last = Promise.resolve();
  new PerformanceObserver(list => {
    const files = list.getEntries().map(e => e.name).filter(shaOf);
    if (!files.length) return;
    files.forEach(url => loaded.add(url));
    clearTimeout(timer);
    // The site works without any of this: a browser that refuses is left alone.
    timer = setTimeout(() => { last = last.then(look).catch(() => {}); }, PAUSE);
  }).observe({ type: 'resource', buffered: true });
})();
