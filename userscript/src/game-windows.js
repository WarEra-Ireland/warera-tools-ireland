/*
 *  THE GAME'S WINDOWS
 *  The windows of the game's that the tools mark (Train, Recruit, Craft, an
 *  employee's event),
 *  each found on the page by the components a mark needs. A game update can
 *  change those. The marks are then gone, and nothing on the page says why.
 *
 *  So every window has signs of its own too, which no mark needs: the
 *  message its title shows, and something it draws only while it has what
 *  is to be marked (the hand's texts and buttons, the tab with the items).
 *  They are the same in every language. Where a window's signs are there
 *  and what is to be marked isn't, for a second and a half at the same
 *  window, the game has changed it: the drawer says so (note), until the
 *  window is known again or the page is loaded anew.
 *
 *  A false note is worse than none. A window without its signs, one with
 *  nothing to mark (no hand dealt, another tab) and a look that failed
 *  give no note: the diagnostics tell them apart (report).
 */
const GameWindows = (() => {
  // Looks in a row before a window counts as changed, and how far apart they are at least, in ms: one is on the page a moment
  // before all of it is, and it can be looked at many times in that moment.
  const LOOKS = 4, APART = 500;
  // Each window's name in the game, its title by the message's id, and what shows that there is something to mark:
  // one of `texts`, messages by their ids, or the open `tab`, by its key. A window without a title of its own goes by that.
  const SIGNS = {
    // "Tap a card to look at it.", "Pick one, the others are lost.", and the button's "Pick a card" and "Pick …".
    train: { name: 'Train', title: '+0cOZb', texts: ['/xd7CC', '/UkyRh', 'hWGJ3o', 'mhNEl6'] },
    // "Reroll all", there only once a hand is dealt.
    recruit: { name: 'Recruit', title: 'mnL248', texts: ['kqA/hn'] },
    // Its other tab crafts tools, which carry no marks.
    craft: { name: 'Craft', title: 'UTfQwZ', tab: 'gear' },
    // Titled by the kind of event. The button's "Pick an option", until one is chosen.
    event: { name: 'Event', title: null, texts: ['TSPG6w'] },
  };
  // The windows the game has changed, by kind, with what of them is missing.
  const changed = new Map(), noted = new Set();
  const tell = () => { for (const fn of noted) fn(); };

  /**
   * One of these windows (`kind`), a dialog laid over the page, for the
   * module that marks it with elements that carry `attribute`:
   *   look(may, afresh)  finds the window, by `find` given each dialog open,
   *              and gives what that found there, null when there is nothing
   *              to mark. Nothing is looked for when it may not be (false).
   *              A dialog that had nothing to mark isn't looked through again
   *              until React has drawn something in it that a search goes
   *              by, or with `afresh`: in My workforce each row the pointer
   *              passes has React draw, and a search each time is seen.
   *   due()      when, as a time, it is to be looked at again though
   *              nothing changed; Infinity when that isn't needed.
   *   report()   the last look and how many marks the window carries, for
   *              the diagnostics.
   *
   * `find` answers with { found (what look() gives; null when it can't be
   * marked), words (a few on it), missing (what isn't there of what the
   * marks need, a list of words, empty when all of it is) }, or with the
   * name of what it looks for (a string) when the dialog has none of it.
   */
  function watch(attribute, kind, find) {
    const { title, texts = [], tab = null } = SIGNS[kind];
    // The last look in words, the last one that failed, and a window with something missing: { dialog, looks, at (the last of them) }.
    let last = 'not looked for', failure = null, suspect = null;
    // The dialogs with nothing to mark: { drawing (the last in it worth a search), it (what known() made of it) }.
    const nothing = new WeakMap();

    // One more look at a window with something missing, when the last one is long enough ago. Whether that makes it a changed one.
    function doubted(dialog) {
      const now = Date.now();
      if (suspect?.dialog !== dialog) suspect = { dialog, looks: 1, at: now };
      else if (now - suspect.at >= APART) Object.assign(suspect, { looks: suspect.looks + 1, at: now });
      return suspect.looks >= LOOKS;
    }

    // One dialog: what it is, as { found, words }; null when it is another window.
    function known(dialog, afresh) {
      const { data: drawing } = PageProbes.read('drawing', dialog, null, title ? [title, ...texts] : texts), was = nothing.get(dialog);
      if (was && !afresh && was.drawing === drawing) { if (was.it) suspect = null; return was.it; }
      nothing.delete(dialog);
      const none = it => { if (drawing != null) nothing.set(dialog, { drawing, it }); return it; };
      const got = find(dialog), read = typeof got === 'string' ? { found: null, words: null, missing: [got] } : got;
      if (!read.missing.length) {
        suspect = null;
        if (changed.delete(kind)) tell();
        return { found: read.found, words: `open: ${read.words}` };
      }
      const signs = PageProbes.read('signs', dialog, '*', title, texts, tab).data;
      const missing = `${read.missing.join(' and ')} not found`, words = read.words ? `${read.words}; ${missing}` : missing;
      if (!signs.titled) return read.found ? { found: read.found, words: `open, by another title: ${words}` } : none(null);
      if (!signs.filled && !read.found) { suspect = null; return none({ found: null, words: 'open, with nothing to mark' }); }
      const sure = doubted(dialog);
      if (sure && changed.get(kind) !== missing) { changed.set(kind, missing); tell(); }
      return { found: read.found, words: `open, ${sure ? 'NOT RECOGNISED' : 'not all there yet'}: ${words}` };
    }

    function look(may = true, afresh = false) {
      if (!may) { suspect = null; return null; }
      let failed = null;
      for (const dialog of document.querySelectorAll('[role="dialog"]')) {
        try {
          const it = known(dialog, afresh);
          if (!it) continue;
          last = it.words;
          return it.found;
        } catch (error) {
          failed = failure = GameLook.trouble(error);
        }
      }
      suspect = null;
      last = failed ? `could not look: ${failed}` : 'not open';
      return null;
    }

    const due = () => suspect && suspect.looks < LOOKS ? suspect.at + APART : Infinity;
    const report = () => [last, `${GameLook.count(attribute)} marks on it`,
      changed.has(kind) && !last.includes('NOT RECOGNISED') && `NOT RECOGNISED earlier on this page: ${changed.get(kind)}`,
      failure && !last.startsWith('could not') && `a look failed earlier: ${failure}`].filter(Boolean).join(' · ');
    return { look, due, report };
  }

  /** A line for the top of the drawer once the game has changed a window the tools mark; null before. */
  function note() {
    const names = [...changed.keys()].map(kind => SIGNS[kind].name);
    if (!names.length) return null;
    const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)} windows` : `${names[0]} window`;
    return `The game changed its ${list}. Our marks there are off until the extension is updated.`;
  }

  /** The id of the game's build this page runs, as its page says it; null when it doesn't. */
  function build() {
    try { return String(JSON.parse(document.getElementById('__NEXT_DATA__').textContent).buildId || '') || null; } catch { return null; }
  }

  /** Calls fn() when note() may say something else. */
  const onNote = fn => { noted.add(fn); };

  return { watch, note, onNote, build };
})();
