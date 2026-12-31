/*
 *  THE BUILDS OF A UNIT OR A COUNTRY
 *  A button by the tabs of a military unit's or a country's page that reads
 *  everyone listed and says how many are built for war, for the economy or
 *  for both, and when how many of them can change that. Nothing is read
 *  until it is pressed.
 *
 *    GroupBuilds.create({ page }) -> { refresh }
 *      page()          the page's state (BattleIntel's), or null: type
 *                      ('mu' or 'country') and groupId. The button and its
 *                      panel are put in it (button, panel).
 *      refresh(state)  the forecast again, once it is half a minute old
 */
const GroupBuilds = (() => {
  // Every row of a list the game gives in pages, read while `active` holds.
  async function pages(name, input, active = () => true) {
    const rows = [], seen = new Set();
    let cursor;
    do {
      const page = await trpc(name, { ...input, limit: 100, ...(cursor ? { cursor } : {}) }, { fresh: true });
      if (!Array.isArray(page?.items)) throw Error('Missing rows');
      rows.push(...page.items);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw Error('Repeated page');
      seen.add(cursor);
    } while (cursor && active());
    return rows;
  }

  const cooldown = () => GameData.get('gameConfig.getGameConfig')?.user?.resetSkillDaysCooldown ?? 7;
  function resetAt(last, days) {
    if (last === null) return 0;
    return (typeof last === 'number' ? last : Date.parse(last)) + days * 86400000;
  }
  function resetLabel(last, days, now) {
    const end = resetAt(last, days);
    if (!Number.isFinite(end)) return 'Respec unknown';
    if (end <= now) return 'Respec ready';
    return 'Respec in ' + formatDuration(Math.ceil((end - now) / 60000) * 60000);
  }

  // What each build is called, and in which of the game's colours.
  const builds = {
    combat: ['War', 'red'], economy: ['Eco', 'green'], mixed: ['Mixed', 'amber'], unknown: ['Unknown', 'gray'],
  };
  // `unread`: how many more are on the roster whose build didn't load.
  function breakdown(kinds, unread = 0) {
    if (!kinds.length) return 'No listed players';
    const counts = { combat: 0, economy: 0, mixed: 0, unknown: 0 };
    for (const kind of kinds) counts[kind]++;
    return Object.entries(counts).filter(([kind, n]) => n || kind === 'combat')
      .map(([kind, n]) => builds[kind][0] + ' ' + Math.round(100 * n / kinds.length) + '% (' + n + ')')
      .join(' · ') + ' · ' + kinds.length + (unread ? ' of ' + (kinds.length + unread) + ' read' : ' listed');
  }

  const horizons = ['Now', 'In 24h', 'In 3d', 'In 7d'];
  function availability(members, filter, days, now) {
    const counts = [0, 0, 0, 0];
    let total = 0, unknown = 0;
    for (const { build, lastReset } of members) {
      if (filter === 'switch' ? !['economy', 'mixed'].includes(build) : filter !== 'all' && build !== filter) continue;
      total++;
      const end = resetAt(lastReset, days);
      if (!Number.isFinite(end)) { unknown++; continue; }
      [0, 1, 3, 7].forEach((daysAhead, i) => {
        if (end <= now + daysAhead * 86400000) counts[i]++;
      });
    }
    return { counts, total, unknown };
  }

  function timeline(state) {
    const panel = state.timeline;
    const { counts, total, unknown } = availability(state.members, state.filter, cooldown(), Date.now());
    panel.style.padding = '8px';
    panel.replaceChildren();
    function add(parent, type, text, style) {
      const el = document.createElement(type);
      el.style.cssText = style;
      el.textContent = text;
      parent.append(el);
      return el;
    }
    const filters = add(panel, 'div', '', 'display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px');
    for (const [key, name] of [['switch','Eco + Mixed'], ['economy','Eco'], ['mixed','Mixed'], ['combat','War'], ['all','All']]) {
      const selected = key === state.filter;
      const button = add(filters, 'button', name, GameLook.badge(selected ? 'green' : 'gray', true) + ';cursor:pointer;min-height:25px');
      button.type = 'button';
      button.setAttribute('aria-pressed', String(selected));
      button.onclick = () => { state.filter = key; timeline(state); };
    }
    const switching = ['switch','economy','mixed'].includes(state.filter);
    add(panel, 'div', switching ? 'Can switch to War' : 'Can respec', GameLook.titleFont + ';margin-bottom:4px');
    if (!total) add(panel, 'div', 'No listed players in this group', '');
    else horizons.forEach((label, i) => {
      const row = add(panel, 'div', '', 'display:grid;grid-template-columns:52px 1fr auto;gap:8px;align-items:center;line-height:20px');
      add(row, 'span', label, '');
      const track = add(row, 'div', '', 'height:9px;overflow:hidden;border-radius:3px;background:' + GameLook.schemes.gray.flat);
      add(track, 'div', '', 'height:100%;background:' + GameLook.bar('green') + ';width:' + counts[i] * 100 / total + '%');
      add(row, 'span', counts[i] + '/' + total, 'text-align:right;min-width:' + (2 * String(total).length + 2) + 'ch;color:' + GameLook.schemes.green.text);
    });
    if (unknown) add(panel, 'div', unknown + ' with unknown timing', 'color:#8daeb4;margin-top:4px');
    if (state.unread) add(panel, 'div', state.unread + ' could not be read', 'color:#8daeb4;margin-top:4px');
    state.next = Date.now() + 30000;
  }

  /** Everyone listed in a unit or a country: records, or ids alone; read while `active` holds. */
  async function roster(type, id, active) {
    if (type === 'mu') {
      const loaded = Players.loaded('mu.getById');
      const mu = loaded?._id === id ? loaded : await trpc('mu.getById', { muId: id }, { fresh: true });
      if (!Array.isArray(mu?.members)) throw Error('Missing members');
      return mu.members;
    }
    return pages('user.getUsersByCountry', { countryId: id }, active);
  }


  function create({ page }) {
    async function scan(state, button) {
      const active = () => page() === state;
      button.disabled = true;
      state.members = null;
      state.timeline.style.padding = '0';
      state.timeline.replaceChildren();
      button.textContent = 'Loading roster…';
      try {
        const rows = await roster(state.type, state.groupId, active);
        if (!active()) return;
        const members = new Map(), missing = [], lost = new Set();
        for (const row of rows) {
          const id = typeof row === 'string' ? row : row?._id;
          if (!id || members.has(id)) continue;
          const cached = Players.fresh(id)?.user;
          const build = cached?.build || skillBuild(row.skills).kind;
          const lastReset = cached?.lastReset !== undefined ? cached.lastReset : row.dates ? row.dates.lastSkillsResetAt ?? null : undefined;
          members.set(id, { build, lastReset });
          if ((!cached && build === 'unknown') || lastReset === undefined) missing.push(id);
        }
        while (missing.length && active()) {
          button.textContent = 'Checking builds · ' + (members.size - missing.length) + '/' + members.size;
          const ids = missing.splice(0, 100), read = await Players.read(ids, 'roster', { retry: false, concurrency: 1 });
          for (const id of ids) {
            const user = read.get(id), member = members.get(id);
            if (!user) {
              // The roster may have had their build all the same.
              if (member.build === 'unknown') lost.add(id);
              continue;
            }
            const kind = skillBuild(user.skills).kind;
            if (kind !== 'unknown') member.build = kind;
            if (user.dates) member.lastReset = user.dates.lastSkillsResetAt ?? null;
          }
        }
        if (!active()) return;
        if (lost.size && lost.size === members.size) throw Error('No builds came back');
        state.unread = lost.size;
        state.members = [...members].filter(([id]) => !lost.has(id)).map(([, member]) => member);
        button.textContent = breakdown(state.members.map(m => m.build), lost.size) + ' ↻';
        timeline(state);
      } catch {
        button.textContent = 'Builds unavailable · Retry';
      } finally {
        button.disabled = false;
      }
    }

    // Puts the button after the line of tabs, once: by the tab's link, else by the header's figure (`figure`).
    function control(state, figure) {
      const tab = state.type === 'mu' ? 'members' : 'citizens';
      const base = '/' + state.type + '/';
      const link = [...document.querySelectorAll('a[href*="' + base + '"]')].find(a =>
        a.getClientRects().length && (a.pathname === base + state.groupId + '/' + tab || a.pathname === base + tab ||
          (state.type === 'mu' && a.pathname === base + state.groupId && !a.closest('aside,header'))));
      let row = link || figure(tab);
      while (row && row !== document.body && (row.clientWidth < 200 || row.querySelectorAll('a,button').length < 2))
        row = row.parentElement;
      if (!row || row === document.body || row.clientHeight > 130) return;
      if (!state.button) {
        const button = state.button = document.createElement('button');
        button.type = 'button';
        button.dataset.intel = 'builds';
        button.style.cssText = GameLook.badge('gray', true) + ';display:flex;white-space:normal;line-height:1.4;padding:4px 8px;cursor:pointer;margin:4px auto;max-width:100%;flex-shrink:0';
        button.textContent = 'Check ' + (state.type === 'mu' ? 'MU' : 'country') + ' builds';
        button.title = 'War, Eco and Mixed builds across the listed roster. Tap to refresh.';
        button.onclick = () => scan(state, button);
        state.filter = 'switch';
        state.panel = document.createElement('div');
        state.panel.style.cssText = 'width:min(100%,420px);margin:0 auto;flex-shrink:0';
        state.timeline = document.createElement('div');
        state.timeline.style.cssText = `font-size:12px;color:${GameLook.colour.text};background:${GameLook.colour.card};border-radius:5px;font-variant-numeric:tabular-nums`;
        state.panel.append(button, state.timeline);
      }
      row.after(state.panel);
    }

    // Looked for while the panel isn't on the page.
    const button = LiveMarks.kind({
      name: 'builds button', attribute: 'data-intel="group"', probe: 'figures', select: 'div', args: [['members', 'citizens']],
      key: ({ name }) => name,
      ready: () => { const state = page(); return !!state?.groupId && !state.panel?.isConnected; },
      wanted: found => found.map(() => null),
      after(found) {
        const state = page();
        if (!state?.groupId || state.panel?.isConnected) return;
        control(state, tab => found.find(f => f.given.name === tab && ReadingMarks.inSight(f.el))?.el);
        // With the panel there nothing is looked for: the marks are told, or their slow look would count it as missed.
        if (state.panel?.isConnected) button.changed();
      },
    });

    return { refresh(state) { if (state.members && !document.hidden && Date.now() >= state.next) timeline(state); } };
  }

  return { create, builds, cooldown, roster, pages, resetAt, resetLabel, breakdown, availability };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = GroupBuilds;
