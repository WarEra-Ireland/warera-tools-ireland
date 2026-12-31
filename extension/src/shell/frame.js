/*
 *  THE EXTENSION'S FRAME
 *  An extension page the content script puts in the game's page, hidden.
 *  The employee model's worker runs here (model/worker.js, on WebAssembly,
 *  which the game's page forbids), and the tools' requests go out from
 *  here, under the extension's host permissions. Only the game's pages may
 *  frame it (web_accessible_resources).
 *
 *  It says it is there to the page that framed it; the content script
 *  answers from the game's address with one end of a MessageChannel, and
 *  everything goes over that port:
 *
 *    { kind: 'fetch', id, url, method, headers, body }
 *        → { kind: 'fetch', id, status, statusText, headers, body } or { kind: 'fetch', id, error }
 *    { kind: 'abort', id }
 *    { kind: 'worker:start', w }, { kind: 'worker:post', w, message, transfer }, { kind: 'worker:stop', w }
 *        → { kind: 'worker:message', w, data }, { kind: 'worker:error', w, message }
 *    { kind: 'ping' }  → { kind: 'pong' }
 *    { kind: 'latest', id }
 *        → { kind: 'latest', id, found: { version, page } } or { kind: 'latest', id, error }
 *      The site's newest version for this browser, and the page to get it
 *      from (RELEASE, written by the build): version null when the site has
 *      none for it. Asked only where the build names an address for it.
 *
 *  Where the game is and where the tools' server is come from the
 *  manifest (Sites). A request anywhere else is refused.
 */
(() => {
  function serve(port) {
    const workers = new Map(), fetching = new Map();
    const reply = message => port.postMessage(message);

    async function get({ id, url, method, headers, body }) {
      if (!Sites.server.some(p => Sites.covers(p, url))) { reply({ kind: 'fetch', id, error: "not the tools' server" }); return; }
      const ctrl = new AbortController();
      fetching.set(id, ctrl);
      try {
        const res = await fetch(url, { method, headers, body, signal: ctrl.signal, credentials: 'omit' });
        const text = await res.text();
        reply({ kind: 'fetch', id, status: res.status, statusText: res.statusText, headers: [...res.headers], body: text });
      } catch (error) {
        if (error?.name !== 'AbortError') reply({ kind: 'fetch', id, error: error?.message || String(error) });
      } finally { fetching.delete(id); }
    }

    // The site's newest version for this browser: latest.json names the
    // version and, by browser, the file it has of it.
    async function newest() {
      const res = await fetch(RELEASE.latest, { cache: 'no-cache', credentials: 'omit' });
      if (!res.ok) throw new Error(`the site answered ${res.status}`);
      const found = await res.json();
      return { version: found?.[RELEASE.browser] && typeof found.version === 'string' ? found.version : null, page: RELEASE.page };
    }

    async function latest({ id }) {
      try {
        reply({ kind: 'latest', id, found: await newest() });
      } catch (error) {
        reply({ kind: 'latest', id, error: error?.message || String(error) });
      }
    }

    function start(w) {
      const worker = new Worker('model/worker.js');
      worker.onmessage = e => reply({ kind: 'worker:message', w, data: e.data });
      worker.onerror = e => {
        e.preventDefault();
        worker.terminate();
        workers.delete(w);
        reply({ kind: 'worker:error', w, message: e.message || 'the model worker could not be started' });
      };
      workers.set(w, worker);
    }

    port.onmessage = ({ data }) => {
      const kind = data?.kind;
      if (kind === 'fetch') get(data);
      else if (kind === 'abort') fetching.get(data.id)?.abort();
      else if (kind === 'worker:start') start(data.w);
      else if (kind === 'worker:post') workers.get(data.w)?.postMessage(data.message, data.transfer);
      else if (kind === 'worker:stop') { workers.get(data.w)?.terminate(); workers.delete(data.w); }
      else if (kind === 'ping') reply({ kind: 'pong' });
      else if (kind === 'latest') latest(data);
    };
  }

  // The content script's port, sent from a game page that framed this one.
  addEventListener('message', e => {
    if (e.source !== parent || e.data?.kind !== 'irish-tools:connect' || !e.ports[0] || !Sites.game.some(p => Sites.covers(p, `${e.origin}/`))) return;
    serve(e.ports[0]);
  });
  parent.postMessage({ kind: 'irish-tools:frame' }, '*');
})();
