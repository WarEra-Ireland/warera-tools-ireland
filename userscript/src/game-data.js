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
 *  Runs in the extension and in Node (module.exports); in the Chrome
 *  extension tap() also runs in the page's own world.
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

  function proceduresOf(url) {
    const m = API.exec(url);
    if (!m) return null;
    try { return decodeURIComponent(m[1]).split(','); } catch { return null; }
  }

  // A value out of a transformer's envelope, when it comes in one.
  function plain(data) {
    const enveloped = data && typeof data === 'object' && 'json' in data && Object.keys(data).every(k => k === 'json' || k === 'meta');
    return enveloped ? data.json : data;
  }

  // The input each procedure of a request was sent, in order: from the
  // request's body, or its address when the input rides there. A batch
  // sends its inputs by place. Empty when they can't be read.
  function inputsOf(url, sent, n) {
    let all;
    try { all = JSON.parse(typeof sent === 'string' && sent ? sent : new URL(url).searchParams.get('input') ?? 'null'); } catch { return []; }
    if (!/[?&]batch=1(&|$)/.test(url)) return [plain(all)];
    return Array.from({ length: n }, (_, i) => plain(all?.[i]));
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
      const when = wanted.get(name);
      if (when === undefined || (when && !when(inputs[i]))) return;
      const data = plain(entries[i]?.result?.data);
      if (data === undefined && !(acts.has(name) && entries[i]?.result)) return;
      const answer = { data, at: Date.now(), input: inputs[i] };
      latest.set(name, answer);
      answers.push(answer);
      kept.push(name);
    });
    if (kept.length) for (const fn of [...listeners]) { try { fn(kept, answers); } catch (e) { console.error('[irish-tools]', e); } }
    return kept;
  }

  /**
   * Goes under `page`'s fetch, the page's own window's: the game's request
   * goes out and its answer comes back untouched. For each request
   * `wants(url)` says whether its answer is to be read, and a copy of that
   * answer's text goes to `read(url, text, sent)` on the side (`sent`: the
   * body the request sent, when it was text). `give(fn)` hands the page a
   * function it may call, or call back: needed where the script runs apart
   * from the page. False when the page has no fetch to go under.
   * In Chrome the extension runs this in the page's own world, and `wants`
   * and `read` ask and tell the script across.
   */
  function tap(page, give, { wants, read }) {
    const native = page.fetch;
    if (typeof native !== 'function') return false;
    const quietly = (fn) => give((...args) => { try { fn(...args); } catch { /* the game goes on regardless */ } });
    const ignore = give(() => {});
    const watched = function (input, init) {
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
    page.fetch = give(watched);
    return true;
  }

  /**
   * Starts listening to the game's answers: `under(hooks)` goes under the
   * page's fetch with the hooks tap() takes (Bridge.tap: tap() on the
   * page's window, or the extension's script in the page's world) and says
   * whether it could. Only a wanted answer is read, and every procedure is
   * counted.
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
  const at = (name) => latest.get(name)?.at ?? null;
  // The input the latest kept answer was asked with, where it could be read.
  const inputOf = (name) => latest.get(name)?.input;
  /** Calls fn(procedures, answers) in batch order, including repeated procedures; returns the way to stop. */
  function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  /** Takes the answers held since listening began (listen's hold), now that the tools have said what they want. */
  function settle() {
    const answers = held || [];
    held = null;
    for (const [url, text, sent] of answers) take(url, text, sent);
  }

  return { want, wantAct, take, note, tap, listen, settle, get, at, inputOf, onChange, seen: () => new Map(seen), isListening: () => listening };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = GameData;
