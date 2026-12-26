// Answers for the site's own scripts, styles and employee model from the
// files the page kept in the browser. Each deploy gives every file a new date
// on GitHub Pages, so without this a deploy that changed only data makes a
// browser download them all again.
//
// It knows nothing of releases. An address asked for with a ?v= or ?w= tag
// is answered with the file kept under exactly that address, or by the
// network. The tags are made from the files' contents, so any version of this
// worker is right for any version of the page. The page itself, data, images,
// the extension's folder and other sites are never answered from here.
//
// The deploy sets ON. As it stands here, and in a local preview, the worker
// removes itself and what was kept: that is also how the live site turns it
// off.
const ON = false;
const KEPT = 'site-files';
const TAGGED = /^(js\/[\w./-]+\.(js|wasm)|[\w-]+\.css)\?[vw]=/;

self.addEventListener('install', () => self.skipWaiting());

if (ON) {
  self.addEventListener('fetch', event => {
    const { method, url, cache } = event.request, { scope } = self.registration;
    // only-if-cached is the page looking for files to keep.
    if (method !== 'GET' || cache === 'only-if-cached' || !url.startsWith(scope) || !TAGGED.test(url.slice(scope.length))) return;
    event.respondWith(answer(event.request));
  });
} else {
  self.addEventListener('activate', event => event.waitUntil(
    Promise.allSettled([self.registration.unregister(), caches.delete(KEPT)])));
}

async function answer(request) {
  let kept;
  try {
    // Storage that doesn't answer is as good as none.
    kept = await Promise.race([caches.match(request.url, { cacheName: KEPT }), new Promise(done => setTimeout(done, 2000))]);
  } catch { /* storage refused */ }
  return kept || fetch(request);
}
