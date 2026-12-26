/*
 *  EMPLOYEE LIVE SYNC  (network; no DOM)
 *  Keeps the loaded team in step with the game without a reload.
 *
 *  A card marked as taken is confirmed from the game: the company's roster
 *  is read again until its history holds a newer pick. Beside that, the
 *  selected employee's company is read again when the page comes back into
 *  view or focus (pick in the game, switch back), when another employee is
 *  selected, and every minute while it stays in view. Each read is one
 *  roster and one estimate request; none while the page is hidden.
 *  When someone joined or left that company, every company is read again,
 *  and again on the next sync while a read of them all hasn't settled
 *  (until then the team stays as it was, which lists everyone once).
 *  Only a new hand, a pick, or a hire or departure is a change: wages and
 *  happiness drift between reads and would replan for nothing.
 *
 *  create(host):
 *    team          the loaded team; set to a new object on a change
 *    selected()    the selected employee's id
 *    busy()        whether an account is loading; shown(): whether the page
 *                  is in view. No sync starts then, or while it isn't
 *    ready(team)   optional: a changed team is about to be the loaded one.
 *                  Resolves, once what it needs is worked out, to a function
 *                  called right after `team` is set
 *    onWaiting(id) a taken card isn't recorded yet: a check ended without it
 *    onConfirmed(id)   one is, with others still to confirm
 *    onChange()    the team changed and no card waits to be confirmed
 */
const EmployeeLiveSync = (() => {
  const EC = typeof module !== 'undefined' && typeof require === 'function' ? require('./employee-core.js') : EmployeeCore;
  const CONFIRM_TRIES = 12, CONFIRM_EVERY_MS = 15000;
  const SYNC_EVERY_MS = 60000, SYNC_GAP_MS = 4000;

  const lastPickAt = emp => (emp.trainingHistory || []).reduce((a, h) => h.pickedAt > a ? h.pickedAt : a, '');
  // Reroll picks aren't written to trainingHistory, so a changed hand counts too.
  const handState = emp => JSON.stringify([emp.pendingTraining ?? null, lastPickAt(emp), emp.potential, emp.potentialMax]);
  // The newest training history entry after `after`, or null.
  const newestPick = (emp, after) => (emp.trainingHistory || []).filter(h => h.pickedAt > after)
    .sort((a, b) => b.pickedAt.localeCompare(a.pickedAt))[0] || null;
  // Whether someone joined `entry` or left it: a hire, a departure, or a
  // move or swap made in the game, which changes another company too.
  function joinedOrLeft(entry, roster) {
    const was = new Set(entry.employees.map(e => e._id)), live = roster.filter(e => !e.leftAt);
    return live.length !== was.size || live.some(e => !was.has(e._id));
  }

  function create(host) {
    // Cards marked as taken since the last load: employee id → { text, … }.
    // A recorded choice invalidates advice until the next server snapshot.
    const taken = new Map();
    // What the last read confirmed: { emp, pick (a training history entry) }
    // or, for a hand dealt in the game, { emp, newHand: 'reroll' | 'dealt' }.
    let confirmed = null;
    // Every company is read again on the next sync while this is set: a read
    // of them all didn't settle, so the team may not show a move or swap yet,
    // and the selected company's roster alone can't tell any more.
    let rescan = false;
    // Bumped when an account loads: a read started before it is dropped.
    let loadId = 0;
    let lastSync = 0, syncing = false;
    // While the page gets a changed team ready no other check starts: one
    // asked for then follows.
    let preparing = false, missed = false;
    // The cards marked since loading(), or null: { id, pending, text, card }.
    let marks = null;

    function find(id) {
      for (const entry of host.team?.companies || []) {
        const emp = entry.employees.find(x => x._id === id);
        if (emp) return { emp, entry };
      }
      return null;
    }

    /** An account has been read, and its team is the loaded one after loaded():
     *  cards marked in between are marked on that team too. */
    function loading() { marks = []; }

    /** A new account's team is loaded: nothing read or marked before it counts,
     *  but for a card marked since loading() whose hand still waits there. */
    function loaded() {
      loadId++;
      rescan = false;
      for (const t of taken.values()) clearTimeout(t.timer);
      taken.clear();
      confirmed = null;
      lastSync = Date.now();
      const since = marks || [];
      marks = null;
      for (const { id, pending, text, card } of since) {
        const emp = find(id)?.emp;
        if (emp && JSON.stringify(emp.pendingTraining) === pending) take(emp, { text, card });
      }
      for (const id of taken.keys()) confirm(id);
    }

    /** Marks a card as taken; `text` names it, `card` is its kind. */
    function take(emp, { text, card }) {
      // The last pick the game had recorded, to tell this one from it.
      const pending = JSON.stringify(emp.pendingTraining);
      taken.set(emp._id, { text, lastPick: lastPickAt(emp), card, pending });
      marks?.push({ id: emp._id, pending, text, card });
    }

    // A recorded choice confirmed from the game: the company's roster is read
    // again until history holds a newer pick, or a Reroll replaces the hand.
    // The history is what counts, not whether a hand is still waiting: once a
    // pick lands the employee can be trained again at once, so a new hand may
    // already be there. The fresh roster replaces the company's (a card can
    // change coworkers too) and advice resumes once no choice is left unconfirmed.
    async function confirm(empId, tries = CONFIRM_TRIES) {
      const t = taken.get(empId), found = find(empId);
      if (!t || !found || t.checking) return;
      clearTimeout(t.timer);
      t.checking = true; t.gaveUp = false;
      let pick = null, roster = null, estimate, rosters = null;
      const { entry } = found, load = loadId;
      try {
        [roster, estimate] = await Promise.all([
          trpc('employee.getCompanyEmployees', { companyId: entry.company._id }, { retry: true, fresh: true }),
          trpc('employee.getCompanyEstimate', { companyId: entry.company._id }, { fresh: true }).catch(() => entry.estimate),
        ]);
        const fresh = Array.isArray(roster) ? roster.find(x => x._id === empId) : null;
        // A Reroll the history doesn't list shows as a different hand.
        const rerolled = t.card === 'reroll' && fresh?.pendingTraining?.offers?.length && JSON.stringify(fresh.pendingTraining) !== t.pending;
        pick = (fresh && newestPick(fresh, t.lastPick)) || (rerolled ? { card: 'reroll' } : null);
        if (pick) rosters = await rostersAfter(entry, roster, estimate);
      } catch (err) { console.warn('[training] pick check failed', err); }
      const still = () => load === loadId && taken.get(empId) === t && !!find(empId);
      if (!still()) { t.checking = false; return; }   // reloaded meanwhile
      // The pick is in, but the other companies' rosters didn't settle: it
      // counts once they do, so the team it leaves lists everyone once.
      if (pick && !rosters) { rescan = true; pick = null; }
      if (!pick) {
        t.checking = false;
        if (tries > 1) t.timer = setTimeout(() => confirm(empId, tries - 1), CONFIRM_EVERY_MS);
        else t.gaveUp = true;
        host.onWaiting(empId);
        return;
      }
      // Others still to confirm pause the advice, so nothing is needed yet.
      if (rosters.size === host.team.companies.length) rescan = leftEvery(rosters);
      const applied = await applyRosters(rosters, still, taken.size === 1);
      t.checking = false;
      if (!applied) return;
      taken.delete(empId);
      confirmed = { emp: empId, pick };
      if (taken.size) host.onConfirmed(empId); else host.onChange();
      follow();
    }
    // The check asked for while the change just taken in was got ready.
    function follow() {
      if (!missed) return;
      missed = false;
      lastSync = 0;
      sync();
    }

    // Fresh rosters and estimates in place of the loaded ones: `fresh` maps a
    // loaded company to { roster, estimate }. Anyone a fresh roster lists has
    // left every company that wasn't read again, so nobody is listed twice.
    // Resolves to whether it did: not once `still` no longer holds.
    async function applyRosters(fresh, still, ahead = true) {
      const from = host.team, next = withRosters(from, fresh);
      let take = null;
      if (ahead && host.ready) {
        preparing = true; missed = false;
        try { take = await host.ready(next); } finally { preparing = false; }
      }
      if (!still()) return false;
      // Another change came in meanwhile: this one goes on top of it.
      if (host.team !== from) host.team = withRosters(host.team, fresh);
      else { host.team = next; take?.(); }
      return true;
    }
    function withRosters(team, fresh) {
      const read = [...fresh].filter(([, f]) => Array.isArray(f.roster));
      const listed = new Set(read.flatMap(([, f]) => f.roster.filter(e => !e.leftAt).map(e => e._id)));
      const now = new Map(read.map(([x, f]) => [x.company._id, f]));
      return { ...team, companies: team.companies.map(x => {
        const f = now.get(x.company._id);
        if (!f) return { ...x, employees: x.employees.filter(e => !listed.has(e._id)) };
        return { ...x, estimate: f.estimate ?? x.estimate ?? null, rosterMissing: false,
          employees: f.roster.filter(e => !e.leftAt).map(e => ({ ...e, traits: EC.currentTraits(e.traits) })) };
      }) };
    }
    // The rosters to take in after `entry`'s was read again: its own, or every
    // company's when someone joined or left it (or `rescan` is set), since
    // whoever left may be in any other now (one batched request for the
    // rosters, one for the estimates). Null when they don't settle: a roster
    // that didn't load, or an employee two rosters both list (read either side
    // of a move). Keep the team as it is then, which lists everyone once.
    async function rostersAfter(entry, roster, estimate) {
      if (!Array.isArray(roster)) return null;
      if (!rescan && !joinedOrLeft(entry, roster)) return new Map([[entry, { roster, estimate }]]);
      const companies = host.team.companies, load = loadId;
      if (!companies.includes(entry)) return null;
      const by = companies.map(x => ({ companyId: x.company._id }));
      const [rosters, estimates] = await Promise.all([
        trpcManyValues('employee.getCompanyEmployees', by, { fresh: true }),
        trpcManyValues('employee.getCompanyEstimate', by, { fresh: true }),
      ]);
      if (load !== loadId || host.team.companies !== companies) return null;
      const read = companies.map((x, i) => x === entry && !Array.isArray(rosters[i]) ? { roster, estimate }
        : { roster: rosters[i], estimate: estimates[i] ?? null });
      const seen = new Set();
      const settled = read.every(f => Array.isArray(f.roster)
        && f.roster.filter(e => !e.leftAt).every(e => !seen.has(e._id) && seen.add(e._id)));
      return settled ? new Map(companies.map((x, i) => [x, read[i]])) : null;
    }
    // Whether someone the team lists is on none of the `fresh` rosters of every
    // company: a departure, or a move whose two sides were read either side of
    // it. One more read of them all, on the next sync, tells which.
    function leftEvery(fresh) {
      const listed = new Set([...fresh.values()].flatMap(f => f.roster.filter(e => !e.leftAt).map(e => e._id)));
      return host.team.companies.some(x => x.employees.some(e => !listed.has(e._id)));
    }

    /** Reads the selected employee's company again, unless it was just read. */
    async function sync() {
      if (preparing) { missed ||= host.shown(); return; }
      if (!host.team || host.busy() || syncing || !host.shown() || Date.now() - lastSync < SYNC_GAP_MS) return;
      const found = find(host.selected());
      if (!found) return;
      lastSync = Date.now();
      // A card marked as taken has its own check, which pauses advice.
      if (taken.has(found.emp._id)) { confirm(found.emp._id); return; }
      if (taken.size) return;
      const { emp: old, entry } = found, load = loadId;
      let roster, estimate, rosters;
      syncing = true;
      try {
        [roster, estimate] = await Promise.all([
          trpc('employee.getCompanyEmployees', { companyId: entry.company._id }, { fresh: true }),
          trpc('employee.getCompanyEstimate', { companyId: entry.company._id }, { fresh: true }).catch(() => entry.estimate),
        ]);
        rosters = await rostersAfter(entry, roster, estimate);
      } catch (err) { console.warn('[training] sync failed', err); return; }
      finally { syncing = false; }
      // Neither reloaded meanwhile nor waiting for a card.
      const still = () => load === loadId && !host.busy() && !taken.size && host.team.companies.includes(entry);
      if (!Array.isArray(roster) || !still()) return;
      if (!rosters) { rescan = true; return; }
      if (rosters.size === host.team.companies.length) rescan = leftEvery(rosters);
      const same = (x, list) => {
        const before = new Map(x.employees.map(e => [e._id, handState(e)])), live = list.filter(e => !e.leftAt);
        return live.length === before.size && live.every(e => before.get(e._id) === handState(e));
      };
      if ([...rosters].every(([x, f]) => same(x, f.roster))) return;
      const fresh = rosters.get(entry).roster.find(e => !e.leftAt && e._id === old._id);
      const pick = fresh && newestPick(fresh, lastPickAt(old));
      let seen = confirmed;
      if (pick) seen = { emp: old._id, pick };
      else if (fresh?.pendingTraining?.offers?.length && JSON.stringify(fresh.pendingTraining) !== JSON.stringify(old.pendingTraining ?? null)) {
        seen = { emp: old._id, newHand: old.pendingTraining?.offers?.length ? 'reroll' : 'dealt' };
      } else if (confirmed?.emp === old._id) seen = null;
      syncing = true;
      try { if (!await applyRosters(rosters, still)) return; }
      finally { syncing = false; }
      confirmed = seen;
      host.onChange();
      follow();
    }

    return { taken, take, confirm, sync, loading, loaded,
      /** sync(), once a minute has passed since the last one. */
      tick() { if (Date.now() - lastSync >= SYNC_EVERY_MS) sync(); },
      get confirmed() { return confirmed; } };
  }

  return { create, CONFIRM_EVERY_MS };
})();
if (typeof module !== 'undefined') module.exports = EmployeeLiveSync;
