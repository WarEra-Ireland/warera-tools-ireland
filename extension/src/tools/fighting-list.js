/*
 *  THE FIGHTING BUILD'S SHOPPING LIST  (no DOM)
 *  What a picked build uses over a number of days, and how much of it the
 *  player has got: from the inventory the game loaded, their purchases since
 *  that was read, and what they ticked off by hand. FightingView keeps one
 *  list a player and draws it.
 *
 *    create(pick, days, now)   a new list
 *    stock(plan, items, …)     the list with what the inventory holds
 *    check(plan, …)            the list with the purchases made since
 *    remaining(row)            how much of a row is still to get
 *    marketEvent(address)      whether a request the game made may have bought something
 *
 *  A list keeps how far the player is, never their transactions.
 */
const FightingList = (() => {
  const same = (a, b) => a && b && Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(key => a[key] === b[key]);

  // Item codes include the tier. All requested stats must meet the roll.
  // Reserve higher rolls for the most demanding unfilled target first.
  function targetFor(rows, code, skills, filled) {
    const matches = rows.filter(r => r.role === 'equipment' && r.code === code &&
      r.stats && Object.entries(r.stats).every(([key, min]) =>
        Number.isFinite(skills?.[key]) && skills[key] >= min));
    const score = r => Object.values(r.stats).reduce((sum, n) => sum + n, 0);
    matches.sort((a,b) => score(b) - score(a));
    return matches.find(r => !r.manual && filled(r) < (r.target ?? 1)) || matches[0];
  }

  function create(pick, days, now) {
    if (!Number.isSafeInteger(days) || days < 1) throw Error('Enter a whole number of days.');
    const { usage, loadout } = pick.build;
    const rows = usage.map(u => {
      const gear = u.role === 'equipment';
      const worn = gear && loadout.phases.some(p => p.gear.some(g =>
        g.same && g.slot === u.slot && g.item?.code === u.code && same(g.item.stats, u.stats)));
      // As in FightingCore.shoppingList, one copy covers both phases until it wears out.
      const units = u.perDay == null ? 0 : Math.ceil(u.perDay * days - 1e-9);
      const target = gear ? Math.max(1, units) : units;
      return { ...u, target, worn: Number(worn), bought: 0, manual: false };
    });
    return { label: pick.label, days, started: now, rows, since: now, seen: [] };
  }

  // Inventory includes equipped items. Count each instance once and keep
  // only purchases newer than the game's most recent stock reading.
  function stock(plan, items, at, equipped) {
    if (!items || !at || at < (plan.stockAt || 0)) return plan;
    const gear = new Map();
    for (const item of [...(items.weapons || []), ...(items.equipments || [])]) {
      if (item?._id && item.state !== 0) gear.set(item._id, item);
    }
    const rows = plan.rows.map(row => {
      const r = { ...row };
      if (r.role === 'equipment') {
        if (!Array.isArray(items.weapons) && !Array.isArray(items.equipments)) return r;
        r.held = 0;
        r.equipped = 0;
      } else {
        if (!items.basics) return r;
        r.held = Number(items.basics[r.code]) || 0;
      }
      if (at !== r.stockAt) r.afterStock = 0;
      r.stockAt = at;
      return r;
    });
    for (const item of gear.values()) {
      const row = targetFor(rows, item.code, item.skills, r => r.held + r.afterStock);
      if (!row) continue;
      row.held++;
      if (equipped.has(item._id)) row.equipped++;
    }
    return { ...plan, rows, stockAt: at };
  }

  const remaining = r => r.manual ? 0 : Math.max(0, r.target -
    (r.held == null ? r.worn + r.bought : r.held + r.afterStock));

  // Read newest first. Overlap the last minute for delayed trades and deduplicate
  // across page boundaries. Only advance the checkpoint after a complete read.
  async function check(plan, userId, request, now) {
    const rows = plan.rows.map(r => ({ ...r }));
    const ids = new Set(plan.seen), recent = new Set(), cursors = new Set();
    const since = Math.max(plan.started, now - 60000);
    let cursor;
    do {
      const page = await request({ userId, transactionType: ['itemMarket', 'trading'], limit: 100,
        ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(page?.items)) throw Error('Missing transactions');
      let past = false;
      for (const tx of page.items) {
        const at = Date.parse(tx.createdAt);
        if (!Number.isFinite(at)) throw Error('Missing transaction date');
        if (at < plan.since) { past = true; continue; }
        if (tx.buyerId !== userId || !tx._id) continue;
        if (at >= since) recent.add(tx._id);
        if (ids.has(tx._id)) continue;
        ids.add(tx._id);
        const gear = tx.transactionType === 'itemMarket';
        if (!gear && tx.transactionType !== 'trading') continue;
        const code = tx.item?.code || tx.itemCode;
        const row = gear ? targetFor(rows, code, tx.item?.skills, r =>
          at > r.stockAt ? r.held + r.afterStock : r.bought + (r.stockAt ? 0 : r.worn))
          : rows.find(r => r.role !== 'equipment' && r.code === code);
        const qty = tx.quantity ?? (gear ? 1 : 0);
        if (row && Number.isSafeInteger(qty) && qty > 0) {
          row.bought += qty;
          if (at > row.stockAt) row.afterStock += qty;
        }
      }
      cursor = past ? null : page.nextCursor;
      if (cursor && cursors.has(cursor)) throw Error('Repeated transaction page');
      cursors.add(cursor);
    } while (cursor);
    return { ...plan, rows, since, seen: [...recent], checked: now };
  }
  // Resource timing signals completion without reading listings, request
  // bodies or responses. A completed order may be unfilled or a sale, so
  // only the transaction ledger can credit it.
  function marketEvent(url) {
    const path = /^https:\/\/api\d*\.warera\.io\/trpc\/([^?#]+)/.exec(url)?.[1];
    return !!path && path.split(/,|%2c/i).some(name =>
      name === 'itemOffer.buyItem' || name === 'tradingOrder.createOrder');
  }

  return { create, check, remaining, marketEvent, stock };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = FightingList;
