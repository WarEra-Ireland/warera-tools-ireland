/*
 *  THE EVENT WINDOW
 *  The game's window for an employee's event, found on the page, and marks
 *  on it. It is a dialog laid over the page that lists the answers in a
 *  column. Each answer's component is given the event as the server has it,
 *  the answer worked out for this player (its chance and cost) and the
 *  answer as the game's settings list it.
 *
 *  An answer's mark goes under it, in the box the game puts round it, so it
 *  covers none of the game's words. HandMarks keeps the marks, and the line
 *  under the answers.
 */
const EventWindow = (() => {
  const MARK = 'data-irish-event';

  // The window with answers to give: { cards ([{ index, el }]), event, defs (the settings' answers, by place) }.
  const seen = GameWindows.watch(MARK, 'event', dialog => {
    const { data: { options, event }, els } = PageProbes.read('event', dialog, '*', MARK);
    // The game draws no answers to an event it has only heard of from a newer server: nothing to mark, and nothing changed.
    if (!options.length && event && !EventTable.of(event.code)) return { found: null, missing: [], words: `${event.code}, an event new to the tools` };
    if (!options.length) return "the event's answers";
    const defs = event.options.map(() => null);
    for (const o of options) defs[o.index] = o.def;
    const cards = options.map(({ index, at }) => ({ index, el: els[at].parentElement })).sort((a, b) => a.index - b.index);
    return { found: { cards, event, defs }, missing: [], words: `${event.code}, ${cards.length} answers` };
  });

  function draw(el, card, { text, scheme }) {
    el.style.cssText = 'display:flex;justify-content:flex-end;margin-top:3px;pointer-events:none;';
    const badge = Object.assign(document.createElement('span'), { textContent: text });
    badge.style.cssText = GameLook.badge(scheme, true);
    el.replaceChildren(badge);
  }

  /** Keeps marks and a line on the window while it is open, as `judge` has them for the event found there (HandMarks.keep). */
  const keep = judge => HandMarks.keep({ name: 'answers to an event', attribute: MARK, seen, judge, draw, hand: ({ event }) => event._id });

  return { keep, report: seen.report };
})();
