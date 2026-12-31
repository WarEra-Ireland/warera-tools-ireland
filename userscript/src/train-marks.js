/*
 *  TRAIN MARKS
 *  The game's Train window priced as the site's Train tab prices a hand:
 *  each training card marked with the profit a day it adds over the
 *  employee's career, green with a tick on the card to take, and a line
 *  under the cards saying why. The hand is read from what the game drew
 *  (TrainWindow), priced by the model worker on the employees Employee
 *  Training read (TrainingView, which reads them when the window first
 *  opens), and marked by TrainRules. The worker takes the hand as the window
 *  shows it, so a hand dealt after the employees were read is priced too,
 *  as soon as the team is planned, before the rest of the summary is
 *  worked out. Until then a bar under the cards shows how far that is.
 *  The window also shows the employee as their last card left them: when
 *  the employees were read before that card, they are read again, once a
 *  hand each time the window is opened. While all that is below what is seen
 *  of the window, a pill at its foot says the card to take (WayDown).
 */
const TrainMarks = (() => {
  // From a hand coming up to its being asked about, in ms: what the game changes together can come in more than one update.
  const SETTLE = 50;
  // The hand on the page (its key), since when it waits, what for
  // (HandBar.progress), the answer, and how long it took.
  let asked = null, since = 0, at = null, train = null, took = null;
  // The last hand the employees were read again for, and its answer from before that: what is said when that read fails.
  let reread = null, behind = null;
  // Whether the window was opened since the employees were last asked for.
  let opened = true;

  // Has the hand priced, once the employees are read.
  function ask(key, hand) {
    if (asked !== key) return;
    if (!hand) train = { error: "couldn't tell whose hand this is." };
    else if (!TrainingView.teamAt()) { if (opened || !TrainingView.failed()) TrainingView.ensure(); }
    else {
      const dealt = JSON.stringify(hand);
      ModelWorker.train({ ...hand, reread: reread === dealt }, { onProgress: p => { if (asked === key) { at = p; marks.changed(); } } }).then(t => {
        if (asked !== key) return;
        if (t.behind && reread !== dealt) {
          reread = dealt;
          behind = t;
          at = null;
          TrainingView.again();
          marks.changed();
          return;
        }
        train = t;
        took = (Date.now() - since) / 1000;
        marks.changed();
      }, e => { if (asked === key) { train = { error: e.message || String(e) }; marks.changed(); } });
    }
    opened = false;
    marks.changed();
  }

  // What the window's marks say (HandMarks.keep's `judge`).
  function judge(found) {
    // Once a card is taken the window shows how it went: nothing to judge.
    if (!found || found.picked) { asked = train = reread = behind = null; opened = true; return null; }
    // Asked again when the hand or the employees read change.
    const { hand } = found, key = JSON.stringify([hand, TrainingView.teamAt()]);
    if (key !== asked) {
      if (asked == null || train) since = Date.now();
      asked = key;
      train = behind = at = null;
      setTimeout(ask, SETTLE, key, hand);
    } else if (behind && !TrainingView.reading()) {
      train = behind;
      behind = null;
    }
    const known = answer();
    return { marks: TrainRules.marks(known), line: known && TrainRules.legend(known), bar: known ? null : HandBar.progress(TrainingView.waitsAt(at, 'cards')),
      below: TrainRules.below(known) };
  }
  // The answer, or that there is nothing to price on: the read failed.
  const answer = () => train || TrainingView.unread();

  const marks = TrainWindow.keep(judge);
  TrainingView.onChange(marks.changed);
  Player.onGate(marks.changed);

  /** What to do with the hand in the open window (TrainRules' pick); null while it is priced, and with none open. */
  const pick = () => asked && answer() ? TrainRules.pick(answer()) : null;

  /** What the marks last priced, in words; for the diagnostics. */
  const report = () => !asked ? 'no hand priced' : !train ? 'pricing' : train.error ? `not priced (${train.error})`
    : `${train.best == null ? 'no card to take' : `take slot ${train.best + 1}`}, ${train.pricing === 'done' ? 'with the plan' : 'where everyone is'}, `
      + `${train.careers} careers, in ${took?.toFixed(1)} s (careers ${((train.ms?.sim || 0) / 1000).toFixed(1)} s)`;

  return { look: marks.look, pick, report };
})();
