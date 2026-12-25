/*
 *  HIRE MARKS
 *  The game's Recruit window judged as the site's Hire tab judges a hand:
 *  each candidate card marked with where they rank among new hands' best,
 *  green on the one to hire, and a line under the cards saying whether to
 *  hire or Reroll all and what the next reroll's energy would earn
 *  otherwise. The hand is read from what the game drew (CandidateCards),
 *  judged by the model worker on the employees Employee Training read
 *  (TrainingView, which reads them when the window first opens), and
 *  marked by HireRules. Until then a bar under the cards shows how far
 *  that is. A hand is judged once the team is planned, before the rest
 *  of the summary is worked out.
 *
 *  Rerolls make the next ones dearer, as on the Hire tab, so the hands
 *  rerolled today are counted here: each Reroll all the game makes on
 *  this device, as its answer arrives (the game's own count is only kept
 *  per hand). A Recruiter's scout shows on the hand as its boost: a
 *  rerolled hand that still carries one shows that Reroll all keeps it,
 *  which is kept, and from then on a scouted hand's rerolls are judged at
 *  the scout's Management.
 */
const HireMarks = (() => {
  const ROLLS = 'hire-rerolls', SCOUT = 'hire-scout-after-reroll', BENCH = 'bench-hands';
  const todayUtc = () => new Date().toISOString().slice(0, 10);
  // The hand last asked about (its key), and the answer to it.
  let asked = null, hand = null, marked = false;
  // What the hand waits for (HandBar.progress), and since when; and how
  // long the last ones took that waited for new hands to be judged and that didn't, in words.
  let at = null, since = 0;
  const took = {};
  // Each company's hand as last seen: its boost, to tell what Reroll all did with it.
  const boosts = new Map();

  const stored = (name, fallback) => Bridge.get(name, null) ?? fallback;
  const store = (name, value) => Bridge.set(name, value);

  /** Hands rerolled today (UTC) that this device saw, for the player playing. */
  function rerollsToday() {
    const me = Player.me()?._id, kept = stored(`${ROLLS}:${me}`, null);
    return me && kept?.day === todayUtc() ? kept.n : 0;
  }
  /** What a rerolled hand showed of a Recruiter's scout: 'kept', 'dropped', or null before one was seen. */
  const scoutAfterReroll = () => stored(SCOUT, null)?.seen ?? null;

  // The game's recruiting answers, each a company's whole hand.
  const HANDS = ['employee.getCandidates', 'employee.recruit', 'employee.rerollAll'];
  for (const name of HANDS) GameData.want(name);
  GameData.onChange(names => {
    if (!Player.gate().ok) return;
    for (const name of HANDS.filter(x => names.includes(x))) {
      const company = GameData.inputOf(name)?.companyId, data = GameData.get(name);
      if (typeof company !== 'string' || !data || typeof data !== 'object') continue;
      const boost = Number(data.recruiterBoost) || 0;
      if (name === 'employee.rerollAll') {
        const me = Player.me()._id, kept = stored(`${ROLLS}:${me}`, null);
        store(`${ROLLS}:${me}`, { day: todayUtc(), n: (kept?.day === todayUtc() ? kept.n : 0) + 1 });
        if (boosts.get(company) > 0) store(SCOUT, { seen: boost > 0 ? 'kept' : 'dropped', at: new Date().toISOString() });
      }
      boosts.set(company, boost);
    }
  });

  function tookNow() {
    const s = `${((Date.now() - since) / 1000).toFixed(1)} s`;
    if (hand.workers) took.first = `${s}, ${hand.workers} at once`; else if (!hand.error) took.next = s;
  }

  function clear() {
    if (marked) CandidateCards.clear();
    marked = false;
  }

  /** Looks for the Recruit window and keeps its marks up to date; called often. */
  function keep() {
    if (!Player.gate().ok) { clear(); return; }
    const found = CandidateCards.look();
    if (!found) { clear(); asked = hand = null; return; }
    const company = found.company ?? GameData.inputOf('employee.getCandidates')?.companyId ?? null;
    const boost = found.boost ?? (boosts.get(company) || 0);
    // The boost the window shows, to tell what the next Reroll all does with it.
    if (company && found.boost != null) boosts.set(company, found.boost);
    const scout = scoutAfterReroll();
    // Asked again when the hand, the rerolls or the employees read change.
    const key = JSON.stringify([company, found.cards.map(c => c.candidate), boost, scout, rerollsToday(), TrainingView.teamAt()]);
    if (asked == null) since = Date.now();
    if (key !== asked) {
      const opened = asked == null;
      if (hand) since = Date.now();
      asked = key;
      hand = at = null;
      if (!company) hand = { error: "couldn't tell which company this hand is for." };
      else if (!TrainingView.teamAt()) { if (opened || !TrainingView.failed()) TrainingView.ensure(); }
      else {
        // New hands on the bench take seconds to judge: kept for the day, per player.
        const benchKey = `${BENCH}:${Player.me()?._id}`;
        ModelWorker.hand({ company, slots: found.cards.map(c => c.candidate), boost, scoutKept: scout === 'kept', rerolls: rerollsToday(), benchKept: stored(benchKey, null) },
          { onProgress: p => { if (asked === key) at = p; } })
          .then(h => { if (h?.benchKept) store(benchKey, h.benchKept); if (asked === key) { hand = h; tookNow(); } }, e => { if (asked === key) hand = { error: e.message || String(e) }; });
      }
    }
    // Nothing to judge on: the read failed, or is still under way.
    if (!hand) hand = TrainingView.unread();
    CandidateCards.mark(found, HireRules.marks(hand), hand ? HireRules.legend(hand, { boost, scout }) : null, hand ? null : HandBar.progress(TrainingView.waitsAt(at, 'hands')));
    marked = true;
  }

  /** What the marks last judged and what has been seen of rerolls, in words; for the diagnostics. */
  const report = () => `${!asked ? 'no hand judged' : !hand ? 'judging' : hand.error ? `not judged (${hand.error})` : `${hand.take || 'nothing to judge'}`}`
    + `${took.first ? ` · with new hands to judge: ${took.first}` : ''}${took.next ? ` · without: ${took.next}` : ''}`
    + ` · ${rerollsToday()} rerolls counted today · a rerolled scouted hand ${scoutAfterReroll() ? `was seen ${scoutAfterReroll() === 'kept' ? 'keeping' : 'dropping'} the boost` : 'not seen yet'}`;

  return { keep, rerollsToday, scoutAfterReroll, report };
})();
