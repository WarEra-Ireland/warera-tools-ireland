/*
 *  GAME DATA
 *  What the game has loaded for the player, read from the game's own
 *  answers as they arrive. This module asks the game's servers for nothing:
 *  it listens to the requests the game makes for itself and keeps the
 *  latest answer of the few procedures a tool has asked for, where one
 *  procedure serves several things only for the input the tool named.
 *  Every other answer is left unread: only its procedure's name is
 *  counted, for the diagnostics. Listings of equipment for sale are never
 *  read.
 *
 *  The game also changes what it loaded by itself, as the player fights,
 *  eats or works. Where the page's side finds the game's own copy
 *  (LiveData), those changes come here too (change): the answer kept is
 *  then the game's own as it stands, and `inPlace` tells a listener that
 *  nothing was loaded.
 *  Runs in the extension and in Node (module.exports); tap() runs in the
 *  extension's script in the page's own world.
 */
const GameData = (() => {
  // The game's API hosts, and the procedures a request names in its path.
  const API = /^https:\/\/api\d*\.warera\.io\/trpc\/([^?#]+)/;
  // Never read: the equipment for sale.
  const BARRED = /^itemOffer\./;
  // Each wanted procedure, with the test its input has to pass (null: any).
  const wanted = new Map(), acts = new Set(), latest = new Map(), seen = new Map(), listeners = new Set();
  let listening = false;
  // Answers held while the tools are still saying what they want (listen's
  // hold): [url, text, sent], in the order they came; null once settled.
  let held = null;

  /**
   * Names a procedure to keep the latest answer of. `when(input)` narrows
   * it to the requests whose input passes: a request whose input can't be
   * read then counts as not passing.
   */
  function want(name, when = null) {
    if (BARRED.test(name)) throw new Error(`${name} is not read.`);
    wanted.set(name, when);
  }

  /**
   * Names something the player does in the game (a move, a training, a
   * hire) to hear of once the game's server has accepted it: its input says
   * what was done, so it is told whether or not the answer carries anything.
   */
  function wantAct(name) {
    want(name);
    acts.add(name);
  }

  /** Whether a procedure may be read at all. */
  const mayRead = (name) => !BARRED.test(name);
  const wants = (name, input) => { const when = wanted.get(name); return when !== undefined && (!when || !!when(input)); };

  function proceduresOf(url) {
    const m = API.exec(url);
    if (!m) return null;
    try { return decodeURIComponent(m[1]).split(','); } catch { return null; }
  }

  // The input each procedure of a request was sent, in order: from the
  // request's body, or its address when the input rides there. A batch
  // sends its inputs by place. Empty when they can't be read.
  function inputsOf(url, sent, n) {
    let all;
    try { all = JSON.parse(typeof sent === 'string' && sent ? sent : new URL(url).searchParams.get('input') ?? 'null'); } catch { return []; }
    if (!/[?&]batch=1(&|$)/.test(url)) return [all];
    return Array.from({ length: n }, (_, i) => all?.[i]);
  }

  // Counts a request's procedures, and says whether a tool wants any.
  function note(url) {
    const names = proceduresOf(url);
    if (!names) return false;
    for (const name of names) seen.set(name, (seen.get(name) || 0) + 1);
    return names.some(name => wanted.has(name));
  }

  /**
   * Takes an answer the game received: its request's URL, the answer's
   * body text, and the body the request sent. A batch answers its
   * procedures in order. Returns the procedures kept.
   */
  function take(url, text, sent) {
    const names = proceduresOf(url);
    if (!names) return [];
    let body;
    try { body = JSON.parse(text); } catch { return []; }
    const entries = Array.isArray(body) ? body : [body], inputs = inputsOf(url, sent, names.length);
    const kept = [], answers = [];
    names.forEach((name, i) => {
      if (!wants(name, inputs[i])) return;
      const data = entries[i]?.result?.data;
      if (data === undefined && !(acts.has(name) && entries[i]?.result)) return;
      const at = Date.now(), answer = { data, at, changed: at, input: inputs[i], inPlace: false };
      latest.set(name, answer);
      answers.push(answer);
      kept.push(name);
    });
    if (kept.length) tell(kept, answers);
    return kept;
  }
  function tell(names, answers) {
    for (const fn of [...listeners]) { try { fn(names, answers); } catch (e) { console.error('[irish-tools]', e); } }
  }

  // --- The game's own copy ---

  const record = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
  const sameInput = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  // `was` with a patch of LiveData's laid over it. What the patch doesn't name stays the same object.
  function patched(was, { set, into = {}, gone = [] }) {
    const is = { ...was, ...set };
    for (const key of Object.keys(into)) is[key] = patched(is[key], into[key]);
    for (const key of gone) delete is[key];
    return is;
  }

  /**
   * Takes a change of the game's own copy, as LiveData tells it. False when
   * it is a patch and what it is to be laid over isn't here: the whole then
   * has to come. What the game had loaded before anything listened comes
   * this way too, and is told as any answer is.
   */
  function change({ name, input, at = null, inPlace, data, patch }) {
    if (!mayRead(name) || !wants(name, input)) return true;
    const had = latest.get(name), same = !!had && sameInput(had.input, input);
    if (patch) {
      if (!same || !record(had.data)) return false;
      data = patched(had.data, patch);
    }
    const answer = { data, at: inPlace && same ? had.at : at, changed: inPlace ? Date.now() : at ?? Date.now(), input, inPlace: !!inPlace };
    // An older answer, of another thing the same procedure serves, is told and not kept.
    if (inPlace || !(had?.at > at)) latest.set(name, answer);
    tell([name], [answer]);
    return true;
  }

  // The procedures whose every change is heard, once the page's side has found where the game keeps them.
  let covered = new Set();
  /** Whether what the game changes of this procedure's answer by itself is heard, so that get() is what the game shows. */
  const isLive = (name) => covered.has(name);

  /**
   * Follows the game's own copy: `under(hooks)` starts the page's side with
   * { wants(name, input), read (change), covers(names) } (PAGE_LINK.follow).
   * To be called once every tool has said what it wants.
   */
  function follow(under) {
    under({ wants: (name, input) => mayRead(name) && wants(name, input), read: change, covers: names => { covered = new Set(names); } });
  }

  /**
   * Goes under `page`'s fetch, the page's own window's: the game's request
   * goes out and its answer comes back untouched. For each request
   * `wants(url)` says whether its answer is to be read, and a copy of that
   * answer's text goes to `read(url, text, sent)` on the side (`sent`: the
   * body the request sent, when it was text). False when the page has no
   * fetch to go under.
   * The extension runs this in the page's own world, and `wants` and `read`
   * ask and tell the tools across (PAGE_LINK).
   */
  function tap(page, { wants, read }) {
    const native = page.fetch;
    if (typeof native !== 'function') return false;
    const quietly = (fn) => (...args) => { try { fn(...args); } catch { /* the game goes on regardless */ } };
    const ignore = () => {};
    page.fetch = function (input, init) {
      const answer = native.call(page, input, init);
      try {
        const url = typeof input === 'string' ? input : String(input?.url ?? input);
        if (wants(url)) {
          const sent = typeof init?.body === 'string' ? init.body : undefined;
          answer.then(quietly(res => { if (res.ok) res.clone().text().then(quietly(text => read(url, text, sent)), ignore); }), ignore);
        }
      } catch { /* the game's request goes on regardless */ }
      return answer;
    };
    return true;
  }

  /**
   * Starts listening to the game's answers: `under(hooks)` goes under the
   * page's fetch with the hooks tap() takes (PAGE_LINK.tap, through the
   * extension's script in the page's world) and says whether it could. Only
   * a wanted answer is read, and every procedure is counted.
   *
   * `hold`: for a script that listens before its tools have all said what
   * they want. Every answer of the game's API (the equipment for sale
   * aside) is held, unread, until settle() takes the wanted ones in order.
   */
  function listen(under, { hold = false } = {}) {
    if (listening) return true;
    const holding = hold ? [] : null;
    const ok = under({
      wants: url => listening && (note(url) || (!!held && !!proceduresOf(url)?.some(name => !BARRED.test(name)))),
      read: (url, text, sent) => { if (held) held.push([url, text, sent]); else take(url, text, sent); },
    });
    if (!ok) return false;
    held = holding;
    listening = true;
    return true;
  }

  const get = (name) => latest.get(name)?.data;
  /** When the server said it: what the game changed of it since leaves that as it was. Null when that isn't known. */
  const at = (name) => latest.get(name)?.at ?? null;
  /** When it last changed, by the server's word or by the game's own hand. */
  const changed = (name) => latest.get(name)?.changed ?? null;
  // The input the latest kept answer was asked with, where it could be read.
  const inputOf = (name) => latest.get(name)?.input;
  /**
   * Calls fn(procedures, answers) in batch order, including repeated
   * procedures; returns the way to stop. An answer is { data, at, changed,
   * input, inPlace }: `inPlace` for one the game changed by itself.
   */
  function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  /** Takes the answers held since listening began (listen's hold), now that the tools have said what they want. */
  function settle() {
    const answers = held || [];
    held = null;
    for (const [url, text, sent] of answers) take(url, text, sent);
  }

  return { want, wantAct, take, tap, listen, settle, follow, get, at, changed, inputOf, isLive, onChange, mayRead, proceduresOf, seen: () => new Map(seen), isListening: () => listening };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = GameData;
