/*
 *  THE EXTENSION, ON THE TOOLS' OWN WEBSITE
 *  A content script on the site's pages. The site can't see the game's list
 *  of a player's tools, nor which plan the in-game tools show, and would
 *  plan another way without them; nor the events their employees wait for an
 *  answer to, nor where candidates they paid for wait. All are among the extension's settings: the site asks for a
 *  player's as it reads them, and gets them here, in the page. Nothing leaves the browser, and nothing is read before it asks.
 *
 *  They talk by events on the document, sent at once, their text in `detail`:
 *
 *    irish-tools:ask    the player's id. Cancelled here, so that the page
 *                       knows at once whether an answer is coming
 *    irish-tools:kept   JSON: { userId, tools, plans, events, slots }
 *      tools   the game's list, { at, tools }, less those its tool window
 *              turned out not to have (ToolHistory), or null when never seen
 *      plans   what the planner kept for them (TrainingView), the texts of
 *              EmployeeKeptPlan's shelf by key, or null
 *      events  those waiting when the game last gave the list (EventMarks),
 *              { at, events }, or null when it never did
 *      slots   the companies where a slot is kept for a hire (Guide),
 *              { at, companies }, or null when the game never said
 */
(() => {
  const ext = globalThis.browser || globalThis.chrome;

  async function keptFor(userId) {
    const names = ['tools-mine', 'tools-gone', 'kept-plans', 'events-mine', 'slots-kept'].map(name => `${name}:${userId}`);
    try {
      const all = await ext.storage.local.get(names), [mine, gone, plans, events, slots] = names.map(name => all[name] ?? null);
      return { tools: mine && { ...mine, tools: mine.tools.filter(t => !gone?.includes(t._id)) }, plans, events, slots };
    } catch { return { tools: null, plans: null, events: null, slots: null }; /* the extension was updated or taken off since the page opened */ }
  }

  document.addEventListener('irish-tools:ask', e => {
    const userId = e.detail;
    if (typeof userId !== 'string') return;
    e.preventDefault();
    keptFor(userId).then(kept => document.dispatchEvent(new CustomEvent('irish-tools:kept', { detail: JSON.stringify({ userId, ...kept }) })));
  });
})();
