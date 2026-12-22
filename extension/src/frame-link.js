/*
 *  THE EXTENSION'S FRAME, FROM THE GAME'S PAGE
 *  The script reaches the tools' server and runs
 *  the employee model through a hidden frame of the extension's own in the
 *  game's page (frame.html). The game's page forbids WebAssembly and
 *  requests to other hosts; an extension's page is not bound by that. The
 *  frame is put on the page when first needed and lives as long as the
 *  tab. It says it is there by a message from the extension's own address;
 *  the script then hands it one end of a MessageChannel, and everything
 *  goes over that.
 *
 *  A phone that locks stands the page, the frame and its worker still, and
 *  they go on when it is unlocked: nothing here is refused for taking long.
 *  When the page is seen again the frame is asked whether it is still
 *  there. One that is gone (taken off the page, or dropped by a phone
 *  short of memory) is replaced by a new one: the requests it had not
 *  answered are sent again (GET only; the others fail, as a dropped
 *  connection would), and each model worker is told it was lost (onlost),
 *  so ModelWorker starts it again and asks again.
 *
 *  Settings live in the extension's storage, read once and written
 *  through. The read starts here, and the tools that ask for a setting
 *  start only once it is done, so Bridge.get answers at once.
 *
 *  Firefox updates the extension by itself, from the site. Chrome does not
 *  update one loaded unpacked, so there the frame is asked, at most every
 *  few hours, which version the site has: a newer one goes in the drawer's
 *  note, and the dock's tab carries a dot meanwhile.
 */
const FrameLink = (() => {
  const ext = globalThis.browser || globalThis.chrome;
  const SELF = new URL(ext.runtime.getURL('')).origin;
  // How long a frame may take to answer while the page is seen, before it counts as gone.
  const PATIENCE = 5000;
  // How often the site is asked for the newest version, where the browser doesn't update the extension itself; the setting that keeps the answer.
  const LATEST_EVERY = 6 * 3600e3, LATEST = 'extension-latest';
  // The frame now: { el, port (once it said it is there), waiting (messages
  // for it until then), began, readyMs, ping (the one unanswered), waited }.
  let frame = null, next = 1, lost = 0, lastLoss = null, permissions = null, settings = {}, watching = false;
  // The site's newest version, as last heard: { at, of (this version, which asked), version, page }.
  let latest = null;
  // Requests not yet answered, by id: { message, resolve, reject }. Questions to the frame itself, by id. Model workers, by id.
  const requests = new Map(), asks = new Map(), workers = new Map();

  function open() {
    if (frame) return frame;
    const el = document.createElement('iframe');
    const f = frame = { el, port: null, waiting: [], began: performance.now(), readyMs: null, ping: null, waited: 0 };
    const hello = e => {
      if (e.origin !== SELF || e.source !== el.contentWindow || e.data?.kind !== 'irish-tools:frame') return;
      removeEventListener('message', hello);
      const channel = new MessageChannel();
      f.port = channel.port1;
      f.port.onmessage = m => { if (frame === f) receive(f, m.data); };
      el.contentWindow.postMessage({ kind: 'irish-tools:connect' }, SELF, [channel.port2]);
      f.readyMs = performance.now() - f.began;
      for (const [message, transfer] of f.waiting.splice(0)) f.port.postMessage(message, transfer);
    };
    f.unhello = () => removeEventListener('message', hello);
    addEventListener('message', hello);
    // A frame that loads and never says it is there was refused, by the page or the browser.
    el.addEventListener('load', () => setTimeout(() => { if (frame === f && !f.port) drop(f, 'the frame loaded but never answered'); }, 2000));
    el.src = ext.runtime.getURL('frame.html');
    el.setAttribute('aria-hidden', 'true');
    el.tabIndex = -1;
    el.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;border:0;visibility:hidden;pointer-events:none;';
    document.documentElement.append(el);
    watch();
    return f;
  }

  function send(message, transfer = []) {
    const f = open();
    if (f.port) f.port.postMessage(message, transfer);
    else f.waiting.push([message, transfer]);
  }

  function receive(f, data) {
    const kind = data?.kind;
    if (kind === 'fetch') {
      const job = requests.get(data.id);
      if (!job) return;
      requests.delete(data.id);
      if (data.error) { job.reject(new TypeError(`Failed to fetch (${data.error})`)); return; }
      const bodiless = data.status === 204 || data.status === 205 || data.status === 304;
      job.resolve(new Response(bodiless ? null : data.body, { status: data.status, statusText: data.statusText || '', headers: data.headers }));
    } else if (kind === 'answer') {
      const ask = asks.get(data.id);
      asks.delete(data.id);
      if (data.error) ask?.reject(new Error(data.error)); else ask?.resolve(data.answer);
    } else if (kind === 'worker:message') workers.get(data.w)?.onmessage?.({ data: data.data });
    else if (kind === 'worker:error') {
      const stand = workers.get(data.w);
      if (!stand) return;
      workers.delete(data.w);
      stand.onerror?.({ message: data.message, preventDefault() {} });
    } else if (kind === 'pong') { if (f.ping === data.n) f.ping = null; }
  }

  // Whether Firefox lets the extension on the game's pages and reach the
  // tools' server: only its background may ask. Asked as the script starts,
  // and each time the page is seen again (it may have been allowed meanwhile).
  function askGranted() {
    ext.runtime.sendMessage({ kind: 'irish-tools:permissions' })
      .then(answer => { permissions = answer || { error: 'no answer' }; }, error => { permissions = { error: error?.message || String(error) }; });
  }

  // Takes a frame off. One that had said it was there was lost: what it
  // was doing goes to a new one. One that never did failed: what waited on
  // it fails too, and the next need tries a new frame.
  function drop(f, why) {
    if (frame !== f) return;
    const wasUp = !!f.port;
    frame = null;
    f.unhello();
    f.el.remove();
    lastLoss = why;
    if (wasUp) lost++;
    for (const [id, job] of [...requests]) {
      if (wasUp && job.message.method === 'GET') continue;
      requests.delete(id);
      job.reject(new TypeError(`Failed to fetch (${why})`));
    }
    for (const job of requests.values()) send(job.message);
    for (const ask of asks.values()) ask.reject(new Error(why));
    asks.clear();
    const stands = [...workers.values()];
    workers.clear();
    for (const stand of stands) {
      if (wasUp && stand.onlost) stand.onlost();
      else stand.onerror?.({ message: why, preventDefault() {} });
    }
  }

  // Each second: a frame taken off the page is gone at once; one asked
  // whether it is there, after the page was hidden, gets PATIENCE of the
  // page being seen to answer. A tick long overdue comes after the page
  // stood still, and does not count.
  function watch() {
    if (watching) return;
    watching = true;
    let last = performance.now();
    setInterval(() => {
      const now = performance.now(), gap = now - last, f = frame;
      last = now;
      if (!f) return;
      if (!f.el.isConnected) { drop(f, "the game's page took the frame off"); return; }
      if (f.ping == null || document.visibilityState !== 'visible' || gap >= 2000) return;
      f.waited += gap;
      if (f.waited >= PATIENCE) drop(f, 'the frame stopped answering');
    }, 1000);
    const ask = () => {
      const f = frame;
      if (document.visibilityState !== 'visible' || !f?.port || f.ping != null) return;
      f.ping = next++;
      f.waited = 0;
      f.port.postMessage({ kind: 'ping', n: f.ping });
    };
    document.addEventListener('visibilitychange', ask);
    addEventListener('pageshow', ask);
  }

  // fetch(url, { method, headers, body, signal }), through the frame: the
  // tools' server only, a text body only. Answered with a Response.
  function request(url, init = {}) {
    return new Promise((resolve, reject) => {
      const aborted = () => reject(new DOMException('The request was aborted.', 'AbortError'));
      if (init.signal?.aborted) return aborted();
      if (init.body != null && typeof init.body !== 'string') return reject(new TypeError('Only a text body goes through the frame.'));
      const id = next++;
      const message = { kind: 'fetch', id, url: String(url), method: (init.method || 'GET').toUpperCase(), headers: [...new Headers(init.headers || {})], body: init.body ?? null };
      requests.set(id, { message, resolve, reject });
      send(message);
      init.signal?.addEventListener('abort', () => {
        if (!requests.delete(id)) return;
        frame?.port?.postMessage({ kind: 'abort', id });
        aborted();
      }, { once: true });
    });
  }

  // A stand-in for a Worker running model/worker.js in the frame.
  function worker() {
    const w = next++;
    const stand = {
      onmessage: null, onerror: null, onlost: null,
      postMessage(message, transfer = []) { if (workers.get(w) === stand) send({ kind: 'worker:post', w, message, transfer }, transfer); },
      terminate() { if (workers.delete(w)) frame?.port?.postMessage({ kind: 'worker:stop', w }); },
    };
    workers.set(w, stand);
    send({ kind: 'worker:start', w });
    return stand;
  }

  // A question for the frame itself ({ kind: 'latest' }), answered with what it found.
  function ask(question) {
    return new Promise((resolve, reject) => {
      const id = next++;
      asks.set(id, { resolve, reject });
      send({ kind: 'ask', id, question });
    });
  }

  // Dotted numbers, the newer first: 2026.1212.931 after 2026.1211.2337.
  const newer = (a, b) => {
    const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
    return false;
  };

  // Asks which version the site has, unless this version heard it lately.
  // Only in a browser that doesn't update the extension itself.
  function lookForNewer() {
    if (EXTENSION_BUILD.updatesItself) return;
    const kept = get(LATEST, null);
    if (kept?.of === SCRIPT_VERSION && Date.now() - kept.at < LATEST_EVERY && Date.now() >= kept.at) { latest = kept; return; }
    ask({ kind: 'latest' }).then(found => {
      if (!found || !/^\d+(\.\d+){0,3}$/.test(found.version || '')) return;
      latest = { at: Date.now(), of: SCRIPT_VERSION, version: found.version, page: String(found.page || '') };
      set(LATEST, latest);
    }, () => { /* asked again on the next page */ });
  }

  const get = (name, fallback) => Object.hasOwn(settings, name) ? structuredClone(settings[name]) : fallback;
  function set(name, value) {
    settings[name] = structuredClone(value);
    ext.storage.local.set({ [name]: value }).catch(() => { /* not kept */ });
  }

  // A line for the top of the drawer: while the extension may not reach
  // the tools' server, or once the site has a newer version than this one
  // (only where the browser doesn't update it itself).
  function note() {
    if (permissions && !permissions.error && !permissions.server) {
      return `The extension isn't allowed to reach the tools' server yet. <a href="${ext.runtime.getURL('options.html')}" target="_blank" rel="noopener">Allow it</a>`;
    }
    if (latest && newer(latest.version, SCRIPT_VERSION) && /^https:\/\/[^"<>]+$/.test(latest.page)) {
      return `Version ${latest.version} of the extension is out; this is ${SCRIPT_VERSION}. ${EXTENSION_BUILD.browser} doesn't update it by itself: <a href="${latest.page}" target="_blank" rel="noopener">get the new one</a>.`;
    }
    return null;
  }

  // The frame's state in a line; for the diagnostics.
  async function report() {
    const f = frame, n = workers.size;
    const state = !f ? 'no frame on the page yet' : !f.port ? 'the frame is loading'
      : `the frame answered in ${Math.round(f.readyMs)} ms, runs ${n} model worker${n === 1 ? '' : 's'}`;
    const granted = !permissions ? 'not heard yet' : permissions.error ? `couldn't tell (${permissions.error})`
      : `the game ${permissions.game ? 'yes' : 'NO'}, the tools' server ${permissions.server ? 'yes' : 'NO'}`;
    const site = EXTENSION_BUILD.updatesItself ? '' : ` · the site's newest: ${latest ? `${latest.version}${newer(latest.version, SCRIPT_VERSION) ? ' (newer)' : ''}` : 'not heard yet'}`;
    return `${state}${lost ? ` · frame lost ${lost}× (last: ${lastLoss})` : lastLoss ? ` · last frame failed: ${lastLoss}` : ''} · allowed: ${granted}${site}`;
  }

  // The settings read, then kept in step with other tabs.
  const settled = ext.storage.local.get(null).then(all => { settings = { ...all }; }, () => { settings = {}; }).then(() => {
    ext.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      for (const [name, { newValue }] of Object.entries(changes)) {
        if (newValue === undefined) delete settings[name]; else settings[name] = newValue;
      }
    });
  });
  settled.then(lookForNewer);
  askGranted();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') askGranted(); });

  return { settled, worker, extension: { name: `${EXTENSION_BUILD.browser} extension`, request, get, set, note, report } };
})();
const EXTENSION = FrameLink.extension;
