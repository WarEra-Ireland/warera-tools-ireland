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
 *  of the summary is worked out. A hand for a company read as full means
 *  the employees were read before its slot came free, so they are read
 *  again, once a hand. So they are when the plan moves someone into the
 *  hand's slot: the hand is paid for, so the slot is kept for it and the
 *  plan made again (Guide.hold). The guide is told when a hand is to be
 *  rerolled, so as not to lead back to it before there is energy for that.
 *
 *  Every reroll costs the same 10 energy, but the day's spare energy goes
 *  first, then what trainings would have had, so the hands rerolled today
 *  are counted here, as on the Hire tab: each Reroll all the game makes on
 *  this device, as its answer arrives (the game's own count is only kept
 *  per hand). A Recruiter's scout shows on the hand as its boost: a
 *  rerolled hand that still carries one shows that Reroll all keeps it,
 *  which is kept, and from then on a scouted hand's rerolls are judged at
 *  the scout's Management.
 */
const HireMarks = (() => {
  const ROLLS = 'hire-rerolls', SCOUT = 'hire-scout-after-reroll', BENCH = 'bench-hands';
  const todayUtc = () => new Date().toISOString().slice(0, 10);
  // From a hand coming up to its being asked about, in ms: a new hand, its boost and the reroll that dealt it can come one after another.
  const SETTLE = 50;
  // The hand on the page (its key), and the answer to it.
  let asked = null, hand = null;
  // The last hand the employees were read again for, and its answer from before that: what is said when that read fails.
  let reread = null, behind = null;
  // Whether the window was opened since the employees were last asked for.
  let opened = true;
  // What the hand waits for (HandBar.progress), and since when; and how
  // long the last ones took that waited for new hands to be judged and that didn't, in words.
  let at = null, since = 0;
  const took = {};
  // Each company's hand as last seen: its boost, to tell what Reroll all did with it.
  const boosts = new Map();
  // Everyone fired on this page, by id: the employees read may be from before,
  // and a hand dealt for the slot they left is judged without them.
  const fired = new Set();

  /** Hands rerolled today (UTC) that this device saw, for the player playing. */
  function rerollsToday() {
    const me = Player.me()?._id, kept = Bridge.get(`${ROLLS}:${me}`, null);
    return me && kept?.day === todayUtc() ? kept.n : 0;
  }
  /** What a rerolled hand showed of a Recruiter's scout: 'kept', 'dropped', or null before one was seen. */
  const scoutAfterReroll = () => Bridge.get(SCOUT, null)?.seen ?? null;

  // The game's recruiting answers, each a company's whole hand.
  const HANDS = ['employee.getCandidates', 'employee.recruit', 'employee.rerollAll'];
  for (const name of HANDS) GameData.want(name);
  GameData.wantAct('employee.fire');
  GameData.onChange((names, answers) => {
    names.forEach((name, i) => { if (name === 'employee.fire' && answers[i].input?.employeeId) fired.add(String(answers[i].input.employeeId)); });
    if (!Player.gate().ok || !names.some(name => HANDS.includes(name) || name === 'employee.fire')) return;
    names.forEach((name, i) => {
      // The game lays a new hand over its copy of the old one too: that is the same hand again.
      if (!HANDS.includes(name) || answers[i].inPlace) return;
      const { data } = answers[i], company = answers[i].input?.companyId;
      if (typeof company !== 'string' || !data || typeof data !== 'object') return;
      const boost = Number(data.recruiterBoost) || 0;
      if (name === 'employee.rerollAll') {
        Bridge.set(`${ROLLS}:${Player.me()._id}`, { day: todayUtc(), n: rerollsToday() + 1 });
        if (boosts.get(company) > 0) Bridge.set(SCOUT, { seen: boost > 0 ? 'kept' : 'dropped' });
      }
      boosts.set(company, boost);
    });
    marks.changed();
  });

  function tookNow() {
    const s = `${((Date.now() - since) / 1000).toFixed(1)} s`;
    if (hand.workers) took.first = `${s}, ${hand.workers} at once`; else if (!hand.error) took.next = s;
  }

  // Has the hand judged, once the employees are read. `q`: ModelWorker.hand's question, but for the new hands kept.
  function ask(key, q) {
    if (asked !== key) return;
    if (!q.company) hand = { error: "couldn't tell which company this hand is for." };
    else if (!TrainingView.teamAt()) { if (opened || !TrainingView.failed()) TrainingView.ensure(); }
    else {
      // New hands on the bench take seconds to judge: kept for the day, per player.
      const benchKey = `${BENCH}:${Player.me()?._id}`;
      ModelWorker.hand({ ...q, benchKept: Bridge.get(benchKey, null) }, { onProgress: p => { if (asked === key) { at = p; marks.changed(); } } }).then(h => {
        if (h?.benchKept) Bridge.set(benchKey, h.benchKept);
        if (asked !== key) return;
        const dealt = JSON.stringify([q.company, q.slots]);
        if (reread !== dealt && (h?.full || h?.take === 'noslot' && h.taker && Guide.hold(q.company))) {
          reread = dealt;
          behind = h;
          at = null;
          TrainingView.again();
          marks.changed();
          return;
        }
        hand = h;
        const { act } = HireRules.pick(h);
        if (act === 'empty' && !h.taker) Guide.release(q.company);
        Guide.weak(q.company, act === 'reroll');
        tookNow();
        marks.changed();
      }, e => { if (asked === key) { hand = { error: e.message || String(e) }; marks.changed(); } });
    }
    opened = false;
    marks.changed();
  }

  // What the window's marks say (HandMarks.keep's `judge`).
  function judge(found) {
    if (!found) { asked = hand = behind = null; opened = true; return null; }
    const company = found.company ?? GameData.inputOf('employee.getCandidates')?.companyId ?? null;
    const boost = found.boost ?? (boosts.get(company) || 0);
    // The boost the window shows, to tell what the next Reroll all does with it.
    if (company && found.boost != null) boosts.set(company, found.boost);
    const scout = scoutAfterReroll(), slots = found.cards.map(c => c.candidate), rerolls = rerollsToday();
    // Asked again when the hand, the rerolls or the employees read change.
    const key = JSON.stringify([company, slots, boost, scout, rerolls, TrainingView.teamAt(), fired.size]);
    if (key !== asked) {
      if (asked == null || hand) since = Date.now();
      asked = key;
      hand = behind = at = null;
      setTimeout(ask, SETTLE, key, { company, slots, boost, scoutKept: scout === 'kept', rerolls, fired: [...fired] });
    } else if (behind && !TrainingView.reading()) {
      hand = behind;
      behind = null;
    }
    const known = answer();
    return { marks: HireRules.marks(known), line: known && HireRules.legend(known, { boost, scout }), bar: known ? null : HandBar.progress(TrainingView.waitsAt(at, 'hands')) };
  }
  // The answer, or that there is nothing to judge on: the read failed.
  const answer = () => hand || TrainingView.unread();

  const marks = CandidateCards.keep(judge);
  TrainingView.onChange(marks.changed);
  Player.onGate(marks.changed);

  /** What to do with the hand in the open window (HireRules' pick); null while it is judged, and with none open. */
  const pick = () => asked && answer() ? HireRules.pick(answer()) : null;

  /** What the marks last judged and what has been seen of rerolls, in words; for the diagnostics. */
  const report = () => `${!asked ? 'no hand judged' : !hand ? 'judging' : hand.error ? `not judged (${hand.error})` : `${hand.take || 'nothing to judge'}`}`
    + `${took.first ? ` · with new hands to judge: ${took.first}` : ''}${took.next ? ` · without: ${took.next}` : ''}`
    + ` · ${rerollsToday()} rerolls counted today · a rerolled scouted hand ${scoutAfterReroll() ? `was seen ${scoutAfterReroll() === 'kept' ? 'keeping' : 'dropping'} the boost` : 'not seen yet'}`;

  return { look: marks.look, pick, rerollsToday, report };
})();
