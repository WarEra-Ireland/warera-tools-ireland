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
 */
const TrainMarks = (() => {
  // The hand last asked about (its key), since when it waits, what for
  // (HandBar.progress), the answer, and how long it took.
  let asked = null, since = 0, at = null, train = null, marked = false, took = null;

  function clear() {
    if (marked) TrainWindow.clear();
    marked = false;
  }

  /** Looks for the Train window and keeps its marks up to date; called often. */
  function keep() {
    if (!Player.gate().ok) { clear(); return; }
    const found = TrainWindow.look();
    // Once a card is taken the window shows how it went: nothing to judge.
    if (!found || found.picked) { clear(); asked = train = null; return; }
    const hand = found.hand;
    // Asked again when the hand or the employees read change.
    const key = JSON.stringify([hand, TrainingView.teamAt()]);
    if (key !== asked) {
      const opened = asked == null;
      if (opened || train) since = Date.now();
      asked = key;
      train = at = null;
      if (!hand) train = { error: "couldn't tell whose hand this is." };
      else if (!TrainingView.teamAt()) { if (opened || !TrainingView.failed()) TrainingView.ensure(); }
      else {
        ModelWorker.train(hand, { onProgress: p => { if (asked === key) at = p; } }).then(t => {
          if (asked !== key) return;
          train = t;
          took = (Date.now() - since) / 1000;
        }, e => { if (asked === key) train = { error: e.message || String(e) }; });
      }
    }
    // Nothing to price on: the read failed, or is still under way.
    if (!train) train = TrainingView.unread();
    TrainWindow.mark(found, TrainRules.marks(train), train ? TrainRules.legend(train) : null, train ? null : HandBar.progress(TrainingView.waitsAt(at, 'cards')));
    marked = true;
  }

  /** What the marks last priced, in words; for the diagnostics. */
  const report = () => !asked ? 'no hand priced' : !train ? 'pricing' : train.error ? `not priced (${train.error})`
    : `${train.best == null ? 'no card to take' : `take slot ${train.best + 1}`}, ${train.pricing === 'done' ? 'with the plan' : 'where everyone is'}, `
      + `${train.careers} careers, in ${took?.toFixed(1)} s (careers ${((train.ms?.sim || 0) / 1000).toFixed(1)} s)`;

  return { keep, report };
})();
