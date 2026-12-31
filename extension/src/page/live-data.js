/*
 *  THE GAME'S OWN COPY OF ITS DATA, AS IT CHANGES
 *  The game keeps what its server answered in a query cache, and copies the
 *  player, their inventory and what they wear into a store of its own. It
 *  changes both by itself afterwards: a meal, a hit, a turn of work are laid
 *  over its copy and nothing is loaded again. The listener under its fetch
 *  (GameData.tap) hears none of that. This module, in the page's own world,
 *  finds the store and the cache from React's tree, listens to both, and
 *  tells what the listener can't know: what the game changed in place, and
 *  what it had loaded before the extension started.
 *
 *    LiveData.follow(window, given) -> { start, drew, asked, stop, report }
 *      given.roots()            the roots React has drawn (ReactUpdates), and
 *      given.root()             the one on the page, for when it is not heard of
 *      given.readable(name)     whether a procedure may be read at all
 *      given.wants(name, input) whether a tool wants it, asked once a query
 *      given.tell(text)         hands over one change, as JSON; false when it
 *                               was a patch with nothing to lay it over
 *      given.covers(names)      the procedures whose every change is heard
 *      start()   once the tools have said what they want; nothing is looked at before
 *      drew()    after each of React's updates
 *      asked(names)  the listener under fetch is to hand over a request's answers itself
 *
 *  A change is { name, input, at, inPlace, data } or, for less to hand over,
 *  { …, patch } in place of the data: { set, into, gone }, the properties
 *  changed, those changed further in, and those no longer there. `at` is
 *  when the server said it: a change in place leaves that as it was.
 *
 *  It only reads, and only by name: of the store the three properties below,
 *  of the cache the queries whose key passes `readable` and `wants`, both
 *  asked before a query's data is looked at. Neither is ever gone through
 *  for anything else, or written to.
 */
const LiveData = (() => {
  // What the store holds, and the query the game copies it from: [name, input].
  const STORE = { me: ['user.getMe'], myInventory: ['inventory.getById', {}], equippedItemsData: ['inventory.equippedItems'] };
  // How long after a look that didn't find both the next one may come, in ms; after the last of them they are given up.
  const LOOKS = [250, 1000, 3000, 8000, 20000, Infinity];
  // Hooks looked through in one component.
  const HOOKS = 400;

  const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
  const hashOf = (name, input) => `${name} ${JSON.stringify(input ?? null)}`;

  // What makes `is` of `was`, or null when nothing does. What is the same object in both is not looked into.
  function difference(was, is) {
    const set = {}, into = {}, gone = [];
    for (const key of Object.keys(is)) {
      const a = was[key], b = is[key];
      if (a === b) continue;
      if (b === undefined) gone.push(key);
      else if (record(a) && record(b)) { const deeper = difference(a, b); if (deeper) into[key] = deeper; } else set[key] = b;
    }
    for (const key of Object.keys(was)) if (!Object.hasOwn(is, key) && was[key] !== undefined) gone.push(key);
    const out = { ...(Object.keys(set).length && { set }), ...(Object.keys(into).length && { into }), ...(gone.length && { gone }) };
    return Object.keys(out).length ? out : null;
  }

  // The game's store among the values a component's hooks go by: the one that holds the player.
  function storeIn(fiber) {
    if (![0, 11, 15].includes(fiber.tag)) return null;
    for (let hook = fiber.memoizedState, i = 0; hook && i < HOOKS; hook = hook.next, i++) {
      const goesBy = Array.isArray(hook.memoizedState) ? hook.memoizedState[1] : null;
      if (!Array.isArray(goesBy)) continue;
      for (const x of goesBy) {
        if (!x || !['getState', 'setState', 'subscribe'].every(k => Object.hasOwn(x, k) && typeof x[k] === 'function')) continue;
        const state = x.getState();
        if (record(state) && 'me' in state) return x;
      }
    }
    return null;
  }
  // The query cache of the client a provider was given.
  function cacheIn(fiber) {
    const client = fiber.memoizedProps?.client;
    // Told by its class before anything is asked of it: the client for the game's server is given under the same name.
    if (!record(client) || !Object.hasOwn(Object.getPrototypeOf(client) ?? {}, 'getQueryCache')) return null;
    const cache = client.getQueryCache();
    return typeof cache?.subscribe === 'function' && typeof cache.getAll === 'function' ? cache : null;
  }

  function follow(page, { roots, root, readable, wants, tell, covers }) {
    let started = false, stopped = false, due = 0, tries = 0, looking = false, framed = false, failed = null;
    const met = new WeakSet();
    // { it, root, off } of each, once found.
    const found = { store: null, cache: null };
    // By query: { name, input, key (in the store), query, said (when the server last did), seen (its data then), crossed (what the
    // tools have), fresh (the server's own, not told yet), stands
    // (its last answer said what the one before did) }, or null for one nobody wants. The store's three by their query's name and input.
    const queries = new WeakMap(), held = new Map(), pending = new Set();
    // When the listener under fetch was first to hand a procedure's answers over: from then on it does.
    const listened = new Map();
    let walked = 0, told = 0, chars = 0, most = 0;

    // Nothing of ours reaches the game: these run inside its own code.
    const quietly = fn => (...args) => { if (stopped) return; try { fn(...args); } catch (error) { failed = String(error?.message || error).slice(0, 200); } };

    // --- What is told ---

    const kept = r => (r.key && found.store ? found.store.it.getState()[r.key] : null) ?? r.query?.state.data;
    const hands = (r, at) => listened.get(r.name) <= at;

    function hand(change) {
      const text = JSON.stringify(change);
      told++;
      chars += text.length;
      most = Math.max(most, text.length);
      return tell(text);
    }

    function send(r) {
      const { name, input, fresh } = r, data = (fresh ? r.query?.state.data : null) ?? kept(r);
      if (data == null || (!fresh && data === r.crossed)) return;
      const change = { name, input, at: r.said ?? null, inPlace: !fresh }, was = r.crossed;
      r.fresh = false;
      r.crossed = data;
      if (!fresh && record(was) && record(data)) {
        const patch = difference(was, data);
        if (!patch || hand({ ...change, patch })) return;
      }
      hand({ ...change, data });
    }

    // At most once a frame, whatever the game changes in between.
    function queue(r) {
      pending.add(r);
      if (framed) return;
      framed = true;
      page.requestAnimationFrame(quietly(() => {
        framed = false;
        const now = [...pending];
        pending.clear();
        for (const r of now) quietly(told => { send(r); if (told && r.stands) send(r); })(r.fresh);
      }));
    }

    // --- The cache ---

    // Whose data a query holds, or null: told by its key alone. One loaded page by page holds something else than the server's answers.
    function known(query) {
      if (queries.has(query)) return queries.get(query);
      const [names, more] = Array.isArray(query.queryKey) ? query.queryKey : [];
      let r = null;
      if (Array.isArray(names) && (more?.type ?? 'query') === 'query') {
        const name = names.join('.'), input = more?.input;
        if (readable(name)) r = held.get(hashOf(name, input)) ?? (wants(name, input) ? { name, input } : null);
      }
      if (r) r.query = query;
      queries.set(query, r);
      return r;
    }

    function cacheChanged({ type, query, action }) {
      if (type !== 'updated' || (action?.type !== 'success' && action?.type !== 'setState')) return;
      const r = known(query);
      if (!r || query.state.data === undefined) return;
      // `manual`: set by the game's own code. Its dataUpdatedAt moves then too, so that is no word of the server's.
      if (action.type !== 'success' || action.manual) { queue(r); return; }
      const { data, dataUpdatedAt } = query.state, same = data === r.seen;
      r.said = dataUpdatedAt;
      r.seen = data;
      // The game copies an answer to its store only when it differs from the one before: when it doesn't, what the store has stands.
      r.stands = same;
      if (!hands(r, dataUpdatedAt)) { r.fresh = true; queue(r); return; }
      r.crossed = data;
      if (same) queue(r); else pending.delete(r);
    }

    // What was there when it was found: told if the listener under fetch hadn't started yet.
    function fromCache(cache) {
      const had = cache.getAll().filter(q => known(q) && q.state.data !== undefined).sort((a, b) => a.state.dataUpdatedAt - b.state.dataUpdatedAt);
      for (const query of had) {
        const r = known(query);
        r.said = query.state.dataUpdatedAt;
        r.seen = query.state.data;
        if (hands(r, r.said)) r.crossed = r.seen; else { r.fresh = true; send(r); }
      }
    }

    // --- The store ---

    function storeChanged(state, before) {
      for (const r of held.values()) if (state[r.key] !== before?.[r.key]) queue(r);
    }
    function fromStore() {
      for (const r of held.values()) {
        if (kept(r) == null) continue;
        // Loaded before anything of ours listened, and not in the cache any more.
        if (r.crossed === undefined && !listened.has(r.name)) r.fresh = true;
        send(r);
      }
    }

    // --- Finding them ---

    const lost = f => !f || (roots().length > 0 && !roots().includes(f.root));

    function use(what, it, at) {
      if (found[what]?.it === it) { found[what].root = at; return false; }
      found[what]?.off?.();
      found[what] = { it, root: at, off: it.subscribe(quietly(what === 'store' ? storeChanged : cacheChanged)) };
      return true;
    }

    function look() {
      looking = false;
      const began = page.performance.now(), on = new Set([...roots(), root()].filter(Boolean));
      if (!on.size) return;
      due = began + LOOKS[tries++];
      const wanting = { store: lost(found.store), cache: lost(found.cache) }, now = {};
      for (const top of on) {
        met.add(top);
        const waiting = [top.current];
        while (waiting.length && ((wanting.store && !now.store) || (wanting.cache && !now.cache))) {
          const fiber = waiting.pop();
          if (!fiber) continue;
          if (wanting.cache && !now.cache) { const it = cacheIn(fiber); if (it) now.cache = [it, top]; }
          if (wanting.store && !now.store) { const it = storeIn(fiber); if (it) now.store = [it, top]; }
          waiting.push(fiber.sibling, fiber.child);
        }
      }
      walked = Math.max(walked, page.performance.now() - began);
      const again = now.store && !use('store', ...now.store);
      if (now.cache && use('cache', ...now.cache)) fromCache(found.cache.it);
      if (now.store) {
        if (!again) fromStore();
        const state = found.store.it.getState();
        covers([...held.values()].filter(r => r.key in state).map(r => r.name));
      }
    }

    return {
      start: quietly(() => {
        if (started) return;
        started = true;
        for (const [key, [name, input]] of Object.entries(STORE)) if (readable(name) && wants(name, input)) held.set(hashOf(name, input), { name, input, key });
        look();
      }),
      drew: quietly(() => {
        if (!started || looking) return;
        for (const top of roots()) if (!met.has(top)) {
          met.add(top);
          tries = due = 0;
          // Until it is found on the new one, nothing says it is still what the page shows.
          if (found.store && lost(found.store)) covers([]);
        }
        if (!(lost(found.store) || lost(found.cache)) || page.performance.now() < due) return;
        // Out of React's update.
        looking = true;
        page.setTimeout(quietly(look), 0);
      }),
      asked(names) { for (const name of names) if (!listened.has(name)) listened.set(name, Date.now()); },
      stop() { stopped = true; for (const f of Object.values(found)) try { f?.off?.(); } catch { /* the page's own */ } },
      /**
       * { started, store and cache (whether each is found), looks (at the
       *   tree since its root was new), over (whether no more are made),
       *   walked (the longest of them, in ms), told (changes handed over),
       *   chars and most (their text's length, all told and at most),
       *   failed (the last error of ours, or null) }.
       */
      report: () => ({ started, store: !!found.store, cache: !!found.cache, looks: tries, over: due === Infinity, walked, told, chars, most, failed }),
    };
  }

  return { follow };
})();
if (typeof module !== 'undefined') module.exports = LiveData;
