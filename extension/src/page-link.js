/*
 *  THE PAGE'S OWN WORLD, FROM CHROME'S CONTENT SCRIPT
 *  Chrome runs an extension's content script in a world of its own: it sees
 *  the game's elements, but nothing the game's scripts put on them (React's
 *  fibers), and its window's fetch is not the page's. So in Chrome the
 *  extension also runs a small script in the page's own world, started
 *  before this one and before the game's own: it reads the game's
 *  components for the script (PageProbes) and listens to the game's fetch
 *  (GameData.tap).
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
 *  The game could listen to these too. It learns nothing it didn't have.
 */
const PageLink = (() => {
  const PROBE = 'irish-tools:probe', ANSWER = 'irish-tools:answer', WANTS = 'irish-tools:wants', READ = 'irish-tools:read';
  let answer = null, probes = 0, failures = 0, lastError = null;
  document.addEventListener(ANSWER, e => { answer = e.detail; }, true);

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
      try { const [url, text, sent] = JSON.parse(e.detail); read(url, text, sent ?? undefined); } catch { /* not one of the game's answers */ }
    }, true);
    return true;
  }

  /** In a few words, for the diagnostics. */
  const report = () => `${there() ? 'it answers' : 'it does NOT answer'}, ${probes} looks${failures ? `, ${failures} failed (last: ${lastError})` : ''}`;

  return { probe, tap, report };
})();
const PAGE_LINK = PageLink;
