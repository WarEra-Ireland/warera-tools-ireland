/*
 *  FIGHTING KEPT PICKS  (storage and rules; no DOM, no network)
 *  The Dashboard's Fighting Build card takes seconds: the companies are
 *  planned and builds searched. Its last picks are kept in the browser, so
 *  the next load shows them at once and searches again only if they no
 *  longer hold.
 *
 *  They are shown for an hour, to the version of the site's scripts that
 *  found them (`tag`). They hold while
 *    - the player is as they were (`signOf`): skills, worn gear, the build
 *      they typed in, companies and who works there;
 *    - each pick, valued at today's prices, is worth about what it was: its
 *      damage and gear within MOVED, its balance within BALANCE_MOVED of what
 *      comes in on a day, and your own build's damage within MOVED.
 *  So whatever a build is valued by counts (prices, leagues, staff) by what it
 *  does to the picks. A better build that turned up since is found by the
 *  next search, an hour on at most.
 *
 *  create({ storage(), tag }) gives
 *    get(account)   what is kept: { sign, damage, snapshot, picks }, the last
 *        three as the card takes them, or null
 *    keep(account, { sign, damage, snapshot, picks })   picks with `detail`,
 *        their evaluation
 *  signOf(source, draft)   the player's sign, from the loaded market
 *        (FightingSnapshot.load's) and the build they typed in, if any
 *  holds(kept, { sign, damage, snapshot })   whether they still do
 *  Storage may be blocked or full: then nothing is kept.
 */
const FightingKeptPicks = (() => {
  const inNode = typeof module !== 'undefined' && module.exports;
  const Core = inNode ? require('./fighting-core.js') : FightingCore;
  const Compare = inNode ? require('./fighting-compare.js') : FightingCompare;
  const { hash } = inNode ? require('./employee-kept-plan.js') : EmployeeKeptPlan;

  const STORE = 'fb-kept-picks-v1';
  const KEPT_MS = 3600e3;
  const ACCOUNTS = 3;
  const MOVED = 0.05, BALANCE_MOVED = 0.03;

  function signOf({ profile, planning, production }, draft = null) {
    const { currentSkills, masteryBoosts, strategicBoosts, unitType, equipped, pillEffect } = profile;
    const companies = planning?.team.companies.map(({ company: c, employees, manager }) =>
      [c._id, c.itemCode, !!c.disabledAt, employees.map(e => [e._id, e.toolItem?._id]), manager?.user]) ?? production?.companies.map(c => c.id);
    return hash(JSON.stringify([currentSkills, masteryBoosts, strategicBoosts, unitType, equipped, pillEffect, companies, draft]));
  }

  const near = (now, was, room) => now === was || now != null && was != null && Math.abs(now - was) <= room;
  function holds(kept, { sign, damage, snapshot }) {
    return kept.sign === sign && near(damage, kept.damage, MOVED * kept.damage) && kept.picks.every(({ candidate, detail }) => {
      if (!candidate) return true;
      const { strategy } = candidate, was = detail.figures;
      const { figures: now, issues } = Core.evaluateStrategy(Compare.withManualGear(snapshot, strategy), strategy);
      return !issues.length && near(now.dailyDamage, was.dailyDamage, MOVED * was.dailyDamage)
        && near(now.equipmentPurchasePrice, was.equipmentPurchasePrice, MOVED * was.equipmentPurchasePrice)
        && near(now.dailyBalance, was.dailyBalance, BALANCE_MOVED * Math.max(0, was.dailyFightingCost + was.dailyBalance));
    });
  }

  // What the card draws of a build; all of it takes 20 KB.
  const drawn = ({ figures, pilled, effectiveSkills, schedule, phases }) => ({ figures, pilled, effectiveSkills, schedule, phases });

  function create({ storage, tag }) {
    function all() {
      const now = Date.now();
      try { return JSON.parse(storage().getItem(STORE) || '[]').filter(e => e.tag === tag && now - e.at >= 0 && now - e.at < KEPT_MS); }
      catch { return []; }
    }
    return {
      get: account => all().find(e => e.account === account) ?? null,
      keep(account, { sign, damage, snapshot, picks }) {
        const entry = { account, tag, at: Date.now(), sign, damage, snapshot: { profile: { equipped: snapshot.profile.equipped } },
          picks: picks.map(({ role, label, explanation, candidate, detail }) => ({ role, label, explanation,
            candidate: candidate && { strategy: candidate.strategy }, detail: candidate && drawn(detail) })) };
        try { storage().setItem(STORE, JSON.stringify([entry, ...all().filter(e => e.account !== account)].slice(0, ACCOUNTS))); }
        catch { /* storage blocked or full */ }
      },
    };
  }

  return { create, signOf, holds };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = FightingKeptPicks;
