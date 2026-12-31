/*
 *  THE PAGE'S OWN WORLD, FROM THE CONTENT SCRIPT
 *  A browser runs an extension's content script in a world of its own: it
 *  sees the game's elements, but nothing the game's scripts put on them
 *  (React's fibers), and its window's fetch is not the page's. So the
 *  extension also runs a small script in the page's own world, started
 *  before this one and before the game's own: it reads the game's
 *  components for the tools (PageProbes), hears of React's updates
 *  (ReactUpdates), listens to the game's fetch (GameData.tap) and follows
 *  the game's own copy of its data (LiveData).
 *
 *  The two talk by events on the page's elements and document, which both
 *  worlds see, and which run their listeners before dispatchEvent returns.
 *  Only text crosses, as JSON: neither world's objects reach the other.
 *    - A probe: this side dispatches PROBE on the element to look in, with
 *      { name, select, args }; the page's side runs it and dispatches ANSWER
 *      on the document with { data } or { error }, all before this side's
 *      dispatchEvent returns.
 *    - The game's answers: for each of the game's requests the page's side
 *      dispatches WANTS with the address, cancelable, and this side cancels
 *      it when the answer is wanted; once that answer's text is in, READ
 *      with [url, text, sent].
 *    - React's updates: after each one, before the browser draws it, the
 *      page's side dispatches CHANGED on the document, with nothing in it.
 *    - The game's own copy: this side dispatches FOLLOW once the tools have
 *      said what they want. For each query the page's side finds it
 *      dispatches WANTED with [name, input], cancelled here when it is
 *      wanted, before it looks at the data; DATA with each change of it,
 *      cancelled when this side can't lay it over what it has; and COVERS
 *      with the names of those whose every change it hears.
 *  The game could listen to these too. It learns nothing it didn't have.
 */
const PAGE_LINK = (() => {
  const PROBE = 'irish-tools:probe', ANSWER = 'irish-tools:answer', WANTS = 'irish-tools:wants', READ = 'irish-tools:read', CHANGED = 'irish-tools:changed',
    FOLLOW = 'irish-tools:follow', WANTED = 'irish-tools:wanted', DATA = 'irish-tools:data', COVERS = 'irish-tools:covers';
  let answer = null, probes = 0, failures = 0, lastError = null, changes = 0;
  const onChanged = new Set();
  document.addEventListener(ANSWER, e => { answer = e.detail; }, true);
  document.addEventListener(CHANGED, () => {
    changes++;
    for (const fn of onChanged) { try { fn(); } catch (e) { console.error('[irish-tools]', e); } }
  }, true);

  /** A probe's answer (PageProbes.read), from the page's world. Throws when it can't be had. */
  function probe(name, root, select, args) {
    answer = null;
    probes++;
    root.dispatchEvent(new CustomEvent(PROBE, { detail: JSON.stringify({ name, select, args }), bubbles: true }));
    const got = answer;
    answer = null;
    const reply = typeof got === 'string' ? JSON.parse(got) : { error: "the extension's script in the page did not answer" };
    if (reply.error) { failures++; lastError = reply.error; throw new Error(reply.error); }
    return reply.data;
  }

  // Whether the page's side is there: a probe of nothing.
  function there() {
    try { probe('given', document.documentElement, null, [[]]); return true; } catch { return false; }
  }

  /**
   * Listens to the game's answers through the page's side (GameData.listen).
   * The page's side is started first, but this side listens whether or not
   * it has answered yet: it asks as the game's requests go out.
   */
  function tap({ wants, read }) {
    document.addEventListener(WANTS, e => { if (typeof e.detail === 'string' && wants(e.detail)) e.preventDefault(); }, true);
    document.addEventListener(READ, e => {
      try { const [url, text, sent] = JSON.parse(e.detail); read(url, text, sent); } catch { /* not one of the game's answers */ }
    }, true);
    return true;
  }

  /** Follows the game's own copy of its data through the page's side (GameData.follow). */
  function follow({ wants, read, covers }) {
    const hear = (type, take) => document.addEventListener(type, e => {
      try { if (take(JSON.parse(e.detail))) e.preventDefault(); } catch { /* not the page's side */ }
    }, true);
    hear(WANTED, ([name, input]) => wants(name, input ?? undefined));
    hear(DATA, change => read(change) === false);
    hear(COVERS, names => { covers(names); });
    document.dispatchEvent(new CustomEvent(FOLLOW));
  }

  /** Calls fn() within each of React's updates: what it does is done before the browser draws. */
  const onUpdate = fn => { onChanged.add(fn); };
  /** Whether React's updates are heard: at least one was. */
  const hears = () => changes > 0;

  /** In a few words, for the diagnostics. */
  const report = () => `${there() ? 'it answers' : 'it does NOT answer'}, ${probes} looks${failures ? `, ${failures} failed (last: ${lastError})` : ''}`;

  /** What is heard of React's updates, for the diagnostics. */
  function updates() {
    let r;
    try { r = probe('updates', document.documentElement, null, []); } catch (e) { return `could not look (${e.message})`; }
    const failed = r.failed ? ` · failed: ${r.failed}` : '', ms = v => `${v.toFixed(2)} ms`;
    if (!r.hook) return `no hook on the page${failed}`;
    if (!r.updates) return (!r.drawn ? 'none yet, the game has drawn nothing' : r.taken ? 'none yet since the extension was updated in this page'
      : 'NOT heard: the game had started before the extension did; loading the page again puts it right') + failed;
    return `heard through ${r.hook === 'ours' ? 'our own hook' : 'a hook that isn\'t this version\'s own'}, ${r.updates} in ${Math.round(r.seconds)} s (${changes} told here)`
      + ` · ${(r.lately / 10).toFixed(1)} a second now, ${r.most} at most in one · our part ${ms(r.spent / r.updates)} each, ${ms(r.longest)} at most`
      + ` · ${r.components} components on the page, gone through in ${ms(r.walk)}${failed}`;
  }

  /** What is followed of the game's own copy of its data, for the diagnostics. */
  function live() {
    let r;
    try { r = probe('live', document.documentElement, null, []); } catch (e) { return `could not look (${e.message})`; }
    const kb = n => `${(n / 1000).toFixed(1)} kB`, failed = r.failed ? ` · failed: ${r.failed}` : '';
    if (!r.started) return `not asked for yet${failed}`;
    const seen = there => there ? 'found' : r.over ? 'NOT found, and no longer looked for' : 'not found yet';
    return `the game's store ${seen(r.store)} · its query cache ${seen(r.cache)}`
      + ` · ${r.looks} looks through the page's components, ${r.walked.toFixed(1)} ms at most`
      + ` · ${r.told} changes told here, ${kb(r.chars)} in all, ${kb(r.most)} at most${failed}`;
  }

  return { probe, tap, follow, onUpdate, hears, report, updates, live };
})();
