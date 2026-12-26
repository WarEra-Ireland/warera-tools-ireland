// Public profile bars, pill timers, the damage left in players and diplomatic ties,
// relative to the viewer's citizenship.
// A pact on an attacking side is context, never a recommendation to fight.
const BattleIntel = (() => {
  // Shared between routes in this tab. Keep only readings and build metadata, never
  // a complete getMe response. A lite profile without skills cannot erase
  // an earlier reading. Keep the observation time even on a cache hit.
  const players = new Map(), TTL = 30000;
  // Room for everyone in the largest battles.
  const KEPT = 6000;
  function remember(user, at, source) {
    if (!user?._id || players.get(user._id)?.at > at) return;
    const skills = {};
    for (const key of ['health', 'hunger']) {
      const { currentBarValue, total } = user.skills?.[key] || {};
      if (!Number.isFinite(currentBarValue) || !Number.isFinite(total) || total <= 0) return;
      skills[key] = { currentBarValue, total };
    }
    // Not every record of the game's carries their worth: then it is as last read.
    const had = players.get(user._id)?.user, worth = user.stats?.wealth;
    players.delete(user._id);
    players.set(user._id, { user: { _id: user._id, username: user.username, skills,
      buffs: { buffEndAt: user.buffs?.buffEndAt, debuffEndAt: user.buffs?.debuffEndAt },
      fight: DamageRules.fighter(user, at), country: user.country, mu: user.mu, wealth: user.rankings?.userWealth?.value ?? had?.wealth,
      // Their coins and what all their gear is worth, as the game last worked them out.
      cash: worth?.money ?? had?.cash, gearValue: worth ? (worth.weapons || 0) + (worth.equipments || 0) : had?.gearValue || 0,
      build: skillBuild(user.skills).kind, lastReset: user.dates ? user.dates.lastSkillsResetAt ?? null : undefined }, at, source });
    if (players.size > KEPT) players.delete(players.keys().next().value);
  }
  const freshPlayer = (id, now) => {
    const saved = players.get(id);
    return saved && now - saved.at < TTL ? saved : null;
  };
  /** Reads these players' records: a map of those that came back, by id. */
  async function readPlayers(ids, source, options) {
    const at = Date.now(), read = new Map();
    const users = await trpcManyValues('user.getUserById', ids.map(userId => ({ userId })), { fresh: true, ...options });
    users.forEach((user, i) => {
      if (user?._id !== ids[i]) return;
      remember(user, at, source);
      read.set(user._id, user);
    });
    return read;
  }
  if (typeof GameData !== 'undefined') {
    const profiles = new Set(['user.getMe', 'user.getUserById', 'user.getUserLite']);
    for (const name of [...profiles, 'mu.getById', 'battle.getById', 'country.getAllCountries', 'round.getLastHits']) GameData.want(name);
    GameData.want('battleRanking.getRanking', input => input?.type === 'user' && ['attacker', 'defender'].includes(input.side));
    GameData.onChange((names, answers) => names.forEach((name, i) => {
      if (profiles.has(name)) remember(answers[i].data, answers[i].at, 'game');
      if (name === 'battleRanking.getRanking') rememberSides(answers[i]);
      if (name === 'round.getLastHits') rememberHits(answers[i]);
    }));
  }

  // Which side each ranked fighter is on, by battle or round, from the
  // rankings the game loads for its own rows.
  const sidesOf = new Map();
  function rememberSides({ data, input }) {
    const rows = data?.items;
    if (!Array.isArray(rows)) return;
    for (const id of [input.battleId, input.roundId]) {
      if (!id) continue;
      if (!sidesOf.has(id)) sidesOf.set(id, new Map());
      for (const row of rows) sidesOf.get(id).set(row.user, input.side);
      if (sidesOf.size > 20) sidesOf.delete(sidesOf.keys().next().value);
    }
  }

  // The hits the game has loaded for its own battle page, by their id, for
  // when the damage left is asked for.
  const heard = new Map();
  function rememberHits({ data, input }) {
    for (const side of ['attacker', 'defender'])
      for (const hit of data?.[side] || []) heard.set(hit._id, { ...hit, side, round: input.roundId });
    while (heard.size > 200) heard.delete(heard.keys().next().value);
  }

  function recent(name) {
    if (typeof GameData !== 'undefined' && Date.now() - GameData.at(name) < 60000) return GameData.get(name);
  }

  function readings(user) {
    function read(key) {
      const { currentBarValue: value, total } = user?.skills?.[key] || {};
      if (!Number.isFinite(value) || !Number.isFinite(total) || total <= 0) return '—';
      return Math.floor(Math.max(0, value)) + '/' + total;
    }
    return ['HP ' + read('health'), 'Food slots ' + read('hunger')];
  }

  // The pill phase running now, or '' for neither. The game sets the
  // debuff's end only once the buff is over, and a player with neither has
  // no effects on their record.
  function pillLabel(user, now) {
    for (const [name, key] of [['Buff', 'buffEndAt'], ['Debuff', 'debuffEndAt']]) {
      const end = user?.buffs?.[key];
      const left = (typeof end === 'number' ? end : Date.parse(end)) - now;
      if (left > 0) return name + ' ends in ' + formatDuration(Math.ceil(left / 60000) * 60000);
    }
    return '';
  }

  /**
   * What the battle multiplies a fighter's damage by. `counted` is that by
   * the game's rules (BattleBonus), and stands unless three or more of their
   * own hits say otherwise: a contract or a pact can't be read. Without it,
   * it comes from the battle's latest hits ([{ user, side, ordered, bonus
   * }]): their own hits' average, else the middle of the fighters like them;
   * 1 without any hits. A country's order is most of a bonus, so `ordered`,
   * whether their country has one for that side, comes before the side
   * itself: alike in both, then in the order, then anyone.
   */
  function bonusOf(hits, { id, side, ordered, counted = null }) {
    const mean = new Map();
    for (const h of hits) {
      const m = mean.get(h.user) || { side: h.side, ordered: h.ordered, sum: 0, n: 0 };
      m.sum += h.bonus; m.n++;
      mean.set(h.user, m);
    }
    const of = m => m.sum / m.n, own = mean.get(id);
    if (counted !== null) return own?.n >= 3 && Math.abs(Math.log(of(own) / counted)) > Math.log(1.15) ? of(own) : counted;
    if (own) return of(own);
    const all = [...mean.values()], alike = all.filter(m => m.ordered === ordered), near = alike.filter(m => m.side === side);
    const like = [near, alike, all].find(list => list.length);
    return like ? DamageRules.median(like.map(of)) : 1;
  }
  const hasOrder = (state, id, side) => !!state.orders?.[side]?.has(players.get(id)?.user.country);

  // The round's latest hits, from the game when it has just loaded them.
  // Whoever dealt one without a reading is looked up, twenty at most a time.
  async function readHits(state) {
    const config = DamageView.config();
    if (!config || !state.round || state.hitting || Date.now() < state.hitsAfter) return;
    state.hitting = true;
    try {
      const loaded = GameData.inputOf('round.getLastHits')?.roundId === state.round && recent('round.getLastHits');
      const got = loaded || await trpc('round.getLastHits', { roundId: state.round }, { fresh: true });
      rememberHits({ data: got, input: { roundId: state.round } });
      const hits = [...heard.values()].filter(h => h.round === state.round && !state.hits.has(h._id));
      // The newest first: a pill taken since a hit leaves it saying nothing.
      const unread = [...new Set(hits.map(h => h.user).reverse())].filter(id => !players.has(id)).slice(0, 20);
      if (unread.length) await readPlayers(unread, 'batch', { retry: false });
      for (const h of hits) {
        const bonus = DamageRules.battleBonus(h, players.get(h.user)?.user.fight, config, Date.now());
        if (bonus) state.hits.set(h._id, { user: h.user, side: h.side, ordered: hasOrder(state, h.user, h.side), bonus });
        if (state.hits.size > 300) state.hits.delete(state.hits.keys().next().value);
      }
    } catch { /* the rows go on without the battle's bonus */ } finally {
      state.hitting = false;
      state.hitsAfter = Date.now() + 30000;
    }
  }

  // The round as it stands: a battle's own record only names it.
  async function readRound(state) {
    if (!state.round || state.rounding || Date.now() < state.roundAfter) return;
    state.rounding = true;
    try {
      const round = await trpc('round.getById', { roundId: state.round }, { fresh: true });
      if (round?._id === state.round) state.standing = round;
    } catch { /* the last reading stands */ } finally {
      state.rounding = false;
      state.roundAfter = Date.now() + 30000;
    }
  }

  // What the game's rules give each fighter here, read again as orders change.
  async function readBonuses(state) {
    const config = DamageView.config();
    if (!config || !state.battle || state.counting || Date.now() < state.bonusAfter) return;
    state.counting = true;
    try {
      const units = [...state.sides?.keys() || [], ...[...state.marks.values()].map(mark => mark.dataset.fighter)].map(id => players.get(id)?.user.mu);
      await (state.bonus ??= BattleBonus.create()).read(state.battle, units, config);
      state.uncounted = false;
    } catch { state.uncounted = true; } finally {
      state.counting = false;
      state.bonusAfter = Date.now() + 30000;
    }
  }

  function pillItems(user) {
    const label = pillLabel(user, Date.now());
    return label ? [[label, label.startsWith('Buff') ? 'green' : 'red']] : [];
  }

  // The pill and the struck-through pill. The heart and cutlery stand in
  // when the game hasn't drawn the viewer's own bars to borrow from.
  const ICON = {
    health: 'M12 21C9 18 2 13 2 8a5.5 5.5 0 0 1 10-3 5.5 5.5 0 0 1 10 3c0 5-7 10-10 13Z',
    hunger: 'M3 2h2v7h2V2h2v7h2V2h2v7q0 3-4 4v9H7v-9q-4-1-4-4ZM21 2v20h-2.5v-8H16V7q0-5 5-5Z',
    green: 'M4.22,11.29L11.29,4.22C13.64,1.88 17.43,1.88 19.78,4.22C22.12,6.56 22.12,10.36 19.78,12.71L12.71,19.78C10.36,22.12 6.56,22.12 4.22,19.78C1.88,17.43 1.88,13.64 4.22,11.29M5.64,12.71C4.59,13.75 4.24,15.24 4.6,16.57L10.59,10.59L14.83,14.83L18.36,11.29C19.93,9.73 19.93,7.2 18.36,5.64C16.8,4.07 14.27,4.07 12.71,5.64L5.64,12.71Z',
    red: 'M22.11 21.46L2.39 1.73L1.11 3L6.81 8.7L4.22 11.29C1.88 13.64 1.88 17.43 4.22 19.78C6.56 22.12 10.36 22.12 12.71 19.78L15.3 17.19L20.84 22.73L22.11 21.46M4.6 16.57C4.24 15.24 4.59 13.75 5.64 12.71L8.23 10.12L9.64 11.53L4.6 16.57M10.78 7.58L9.36 6.16L11.29 4.22C13.64 1.88 17.43 1.88 19.78 4.22C22.12 6.56 22.12 10.36 19.78 12.71L17.85 14.65L16.43 13.23L18.36 11.29C19.93 9.73 19.93 7.2 18.36 5.64C16.8 4.07 14.27 4.07 12.71 5.64L10.78 7.58Z',
  };
  function markIcon(colour) {
    const svg = (name, attrs) => {
      const el = document.createElementNS('http://www.w3.org/2000/svg', name);
      for (const key in attrs) el.setAttribute(key, attrs[key]);
      return el;
    };
    const icon = svg('svg', { viewBox: '0 0 24 24', width: 11, height: 11, fill: 'currentColor', 'aria-hidden': 'true' });
    icon.style.flexShrink = '0';
    icon.append(svg('path', { d: ICON[colour] }));
    return icon;
  }

  function relation(home, side) {
    const id = side?._id;
    if (!id) return '';
    if (home._id === id) return 'Home';
    const ties = [];
    // The v0.25 alliance rework retired the bilateral allies list.
    if (home.allianceId && home.allianceId === side.allianceId) ties.push('Alliance');
    if (home.defensivePacts?.includes(id)) ties.push('Defensive pact');
    return ties.join(' + ');
  }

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

  async function battles(id) {
    if (id) {
      const loaded = recent('battle.getById');
      return [loaded?._id === id ? loaded : await trpc('battle.getById', { battleId: id }, { fresh: true })];
    }
    return pages('battle.getBattles', { isActive: true });
  }

  const profile = /^\/user\/([a-f0-9]{24})\/?$/i;
  const battle = /^\/battles?(?:\/([a-f0-9]{24}))?\/?$/i;
  const linkId = (a, re) => a?.origin === location.origin && re.exec(a.pathname)?.[1];
  let current;
  function clear() {
    current?.panel?.remove();
    current?.damage?.close();
    current?.ranges?.close();
    current?.marks.forEach(mark => mark.remove());

    current = null;
  }

  // Copy the live game's track, fill, icon and type. Never carry the
  // viewer's numbers, refill countdown, extension marks or IDs across.
  function templates() {
    const found = new Map();
    try {
      const { data, els } = PageProbes.read('bars', document, 'div[style*="scaleX("]');
      for (const { skill, at } of data) {
        const fill = els[at], track = fill?.parentElement;
        if (!track || !['health', 'hunger'].includes(skill) || fill.closest('[data-intel]')) continue;
        if (!found.has(skill) || track.clientHeight > found.get(skill).parentElement.clientHeight)
          found.set(skill, fill);
      }
    } catch { /* use the theme until the game has mounted its bars */ }
    return found;
  }

  function skillIcon(fill) {
    const source = fill?.parentElement.parentElement.querySelector('svg');
    if (!source) return null;
    const icon = source.cloneNode(true);
    icon.style.color = getComputedStyle(source).color;
    icon.style.flexShrink = '0';
    icon.setAttribute('aria-hidden', 'true');
    return icon;
  }

  function meter(fill, label, colour, fraction) {
    const source = fill?.parentElement.parentElement;
    const shell = source?.cloneNode(false) || document.createElement('span');
    const track = fill?.parentElement.cloneNode(false) || document.createElement('span');
    const ink = fill?.cloneNode(false) || document.createElement('span');
    const caption = source && [...source.children].find(el => el !== fill.parentElement && !el.hasAttribute('data-irish-bar'));
    const icon = skillIcon(fill);
    const value = caption?.cloneNode(false) || document.createElement('span');
    shell.style.cssText += ';position:relative;display:flex;flex:1 1 98px;min-width:0;width:100%;max-width:175px;align-items:center;';
    shell.style.height = '16px';
    shell.style.minHeight = '0';
    track.style.minHeight = '0';
    track.style.cssText += ';display:block;position:relative;width:100%;overflow:hidden;height:16px;';
    if (!fill) track.style.cssText += `background:${GameLook.colour.field};border-radius:4px;box-shadow:0 0 0 1px ${GameLook.colour.edge};`;
    if (!fill) ink.style.background = GameLook.bar(colour);
    ink.style.cssText += ';display:block;width:100%;height:100%;transform-origin:left;transform:scaleX(' +
      (Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0) + ');';
    track.append(ink);
    value.style.cssText += ';position:absolute;inset:0;display:flex;align-items:center;justify-content:center;gap:3px;padding:0;white-space:nowrap;font-size:12px;font-weight:var(--app-font-weight,700);' + GameLook.stroke;
    if (icon) value.append(icon);
    const nativeText = caption && [...caption.querySelectorAll('span')].find(el => /[0-9]/.test(el.textContent));
    if (nativeText) {
      const style = getComputedStyle(nativeText);
      for (const prop of ['fontFamily', 'fontSize', 'fontWeight', 'textShadow', 'color'])
        value.style[prop] = style[prop];
    }
    const number = label.split(' ').pop().replace('/', ' / ');
    value.append(icon ? number : (colour === 'red' ? 'HP ' : 'Food ') + number);
    shell.append(track, value);
    for (const el of [shell, ...shell.querySelectorAll('*')]) {
      for (const attr of [...el.attributes]) {
        if (/^(id$|on|aria-|data-irish|title$|tabindex$)/i.test(attr.name)) el.removeAttribute(attr.name);
      }
    }
    shell.setAttribute('aria-label', label);
    return shell;
  }

  // One line in the battle's fixed-height row. Keep the numbers clear
  // of the fill, even at zero, and retain the maximum for screen readers.
  function fighterBar(fill, label, fraction, skill) {
    const health = skill === 'health';
    const track = document.createElement('span'), ink = document.createElement('span');
    const icon = skillIcon(fill) || markIcon(skill);
    track.setAttribute('role', 'img');
    track.setAttribute('aria-label', label);
    track.style.cssText = 'display:flex;align-items:center;justify-content:center;position:relative;isolation:isolate;overflow:hidden;'
      + 'height:100%;border-radius:4px;background:#111b1e;box-shadow:0 0 0 1px ' + GameLook.colour.edge + ',inset 0 0 0 1px #243437;'
      + 'min-width:max-content;box-sizing:border-box;padding:0 1px;gap:var(--icon-gap,2px);color:#f1f6f7;flex:0 1 var(--' + skill + ');';
    ink.style.cssText = 'position:absolute;inset:0 auto 0 0;z-index:-1;width:' + Math.min(100, Math.max(0, fraction * 100)) + '%;'
      + 'background:linear-gradient(45deg,' + (health ? '#166947,#258458' : '#8a3f35,#b15242') + ')';
    icon.style.cssText = 'flex:none;width:1em;height:1em;font-size:inherit;color:' + (health ? '#b4eed0' : '#ffc4b7');
    track.append(ink, icon, label.split(' ').pop().split('/')[0]);
    return track;
  }

  // Damage can gain a badge or loot while the fighter's bars stay still.
  function damageWidth(host) {
    const contents = document.createRange();
    contents.selectNodeContents(host.children[1]);
    return Math.ceil(contents.getBoundingClientRect().right - host.getBoundingClientRect().left);
  }

  // Measure after insertion. The column sizes itself to its contents, so
  // the width of the name alone says little about the space for the bars.
  function fitFighterBars(mark, timer) {
    const width = mark.clientWidth;
    const small = width < 160;
    mark.style.cssText += small
      ? ';--health:35px;--hunger:29px;font-size:.75rem;height:14px;gap:4px'
      : ';--health:70px;--hunger:70px;font-size:.85rem;height:15px;gap:5px';
    if (!timer) return;
    const tag = timer.parentElement;
    tag.style.fontSize = width < 100 ? '10px' : small ? '11px' : '12px';
    tag.style.flexShrink = '0';
    tag.firstElementChild.style.cssText = 'flex:none;width:1em;height:1em';
    // On a very narrow phone the timer can sit beside damage, but only
    // when the game left space there (loot and badges can take it).
    if (width <= 112) {
      const spare = width - damageWidth(mark.parentElement) - 3;
      if (tag.offsetWidth > spare) timer.textContent = timer.textContent.replace(/h.*/, 'h');
      if (tag.offsetWidth <= spare) {
        tag.style.cssText += ';position:absolute;right:0;bottom:100%;height:16px';
        mark.style.cssText += ';--health:42px;--hunger:35px';
        return;
      }
    }
    if (mark.scrollWidth > width || tag.offsetWidth + (small ? 72 : 150) > width)
      timer.textContent = timer.textContent.replace(/h.*/, 'h');
    if (mark.scrollWidth > width) mark.style.cssText += ';gap:2px;--icon-gap:1px;font-size:11px';
    if (mark.scrollWidth > width) mark.style.fontSize = '10px';
  }

  function put(state, host, items, compact = false) {
    if (!host || !items.length) return;
    state.used.add(host);
    const native = items[0].length > 2 ? (state.templates ??= templates()) : null;
    const meters = compact && state.id && native;
    const layout = meters && [host.parentElement.clientWidth, items.length > 2 && damageWidth(host)];
    const signature = JSON.stringify([items, compact, layout, native && [...native].map(([key, f]) =>
      [key, f.className, f.parentElement.clientHeight, !!f.parentElement.parentElement.querySelector('svg')])]);
    let mark = state.marks.get(host);
    if (mark?.parentElement === host && mark.dataset.intel === signature) return;
    const previous = mark;
    mark = document.createElement('span');
    mark.dataset.intel = signature;
    mark.style.cssText = 'display:flex;flex-wrap:wrap;justify-content:center;gap:3px;max-width:100%;margin-block:2px;pointer-events:none;letter-spacing:normal;text-transform:none';
    if (meters) mark.style.cssText = 'display:flex;position:relative;width:210px;max-width:100%;align-items:center;align-self:flex-start;'
      + 'pointer-events:none;white-space:nowrap;font-weight:var(--app-font-weight,600);line-height:1;font-variant-numeric:tabular-nums;' + GameLook.stroke;
    else if (compact) mark.style.cssText = 'display:grid;grid-template-columns:calc(13px + 3ch) calc(13px + 2ch);grid-auto-flow:column;grid-auto-columns:max-content;font-size:10px;font-weight:var(--app-font-weight,600);column-gap:5px;align-items:center;align-self:flex-start;pointer-events:none;white-space:nowrap;line-height:11px;font-variant-numeric:tabular-nums'
      + (state.type === 'mu' ? ';align-self:center;margin-left:10px;flex-shrink:0' : '')
      // The game's rows have a fixed height, with room for one line of ours: a
      // range takes that of the health and food it is worked out from. All
      // are as wide, for their bars to be told apart.
      + (items[0][1] === 'range' ? ';grid-template-columns:minmax(0,1fr) max-content;grid-auto-flow:row;width:100px;max-width:100%' : '');
    else if (native) mark.style.cssText += ';width:min(244px,100%);flex-wrap:wrap;justify-content:flex-start;gap:4px;align-self:flex-start;margin-top:4px';
    let timer, figure;
    for (const [label, colour, fraction, skill] of items) {
      if (meters && skill) {
        mark.append(fighterBar(native.get(skill), label, fraction, skill));
        continue;
      }
      if (compact) {
        const tag = document.createElement('span');
        const tagStyle = 'display:flex;align-items:center;justify-content:flex-start;font-variant-numeric:tabular-nums;gap:2px;font-size:10px;line-height:11px;font-weight:var(--app-font-weight,600);' + GameLook.stroke;
        if (colour === 'range') {
          const { bar, pill, ...drawn } = DamageRanges.mark(label);
          figure = drawn.figure;
          bar.style.gridColumn = '1 / -1';
          mark.append(bar, figure);
          // A pill counted but not taken yet, where a running one has its timer.
          if (pill && items.length < 2) {
            const icon = markIcon('green');
            icon.style.color = GameLook.colour.muted;
            mark.append(icon);
          }
          continue;
        }
        if (!skill) {
          tag.style.cssText = tagStyle + 'color:' + GameLook.schemes[colour].text;
          tag.setAttribute('aria-label', label);
          timer = document.createElement('span');
          timer.textContent = label.split(' in ')[1].replace(' 0m', '').replace(' ', '');
          tag.append(markIcon(colour), timer);
          mark.append(tag);
          continue;
        }
        // Borrow the game's glyph, not the viewer's dimmed resource state.
        const icon = skillIcon(native.get(skill));
        const tint = skill === 'health' ? '#98ceb1' : '#ecada2';
        const count = label.split(' ').pop().split('/')[0];
        const name = skill === 'health' ? 'HP' : 'Food';
        tag.style.cssText = tagStyle + 'color:' + tint;
        tag.setAttribute('aria-label', name + ' ' + count);
        if (icon) { icon.style.color = 'inherit'; icon.style.fontSize = '11px'; }
        tag.append(icon || name + ' ', count);
        mark.append(tag);
        continue;
      }
      if (skill) {
        const bar = meter(native.get(skill), label, colour, fraction);
        bar.style.flexBasis = 'calc(50% - 2px)';
        mark.append(bar);
        continue;
      }
      const tag = document.createElement('span');
      tag.style.cssText = GameLook.badge(colour, true);
      tag.textContent = label;
      mark.append(tag);
    }
    if (compact && previous?.parentElement === host) {
      previous.replaceChildren(...mark.childNodes);
      previous.dataset.intel = signature;
      previous.style.cssText = mark.style.cssText;
      mark = previous;
    } else {
      if (previous?.parentElement === host) previous.replaceWith(mark);
      else {
        previous?.remove();
        host.append(mark);
      }
      state.marks.set(host, mark);
    }
    // A timer too wide for the row keeps its hours.
    if (meters) fitFighterBars(mark, timer);
    else if (timer && (host.scrollWidth > host.clientWidth || figure?.scrollWidth > figure?.clientWidth)) timer.textContent = timer.textContent.replace(/h.*/, 'h');
  }

  function vitals(user) {
    const values = readings(user);
    return ['health', 'hunger'].map((key, i) => {
      const skill = user.skills?.[key];
      return [values[i], i ? 'amber' : 'red', skill?.currentBarValue / skill?.total, key];
    });
  }

  function label(root, text) {
    if (!text) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      if (node.data.trim() !== text) continue;
      const el = node.parentElement;
      if (!el.closest('nav,aside,script,style,svg,[data-intel],[aria-hidden="true"]') && el.getClientRects().length) return el;
    }
    return null;
  }

  function markSides(state, root, sides) {
    // The scoreboard puts defenders on the left. The flag links are
    // fixed-size images, so use a separate line on their shared card.
    const [attacker, defender] = sides;
    const items = [];
    for (const side of [defender, attacker]) {
      if (!side.tie) continue;
      items.push([side.name + ' · ' + side.tie, side.tie === 'Defensive pact' ? 'amber' : 'green']);
    }
    if (attacker.tie && defender.tie) items.push(['Check MU orders', 'red']);
    if (!items.length && state.id) items.push([state.complete ? 'No listed ties' : 'Ties unavailable', 'gray']);
    // A card in the list without a tie gets no line, so its layout isn't read.
    if (!items.length) return;
    if (state.id) {
      const flags = sides.map(side => document.querySelector('a[href$="/country/' + CSS.escape(side._id) + '"]'));
      if (flags.every(Boolean)) {
        root = flags[0].parentElement;
        while (root && !root.contains(flags[1])) root = root.parentElement;
      }
    }
    while (root && root !== document.body && (root.clientWidth < 140 ||
        getComputedStyle(root).display === 'contents' || root.clientHeight < 48)) root = root.parentElement;
    if (!root || root === document.body) return;
    const card = root.closest('a[href*="/battle/"]');
    if (card && card.firstElementChild && getComputedStyle(card.firstElementChild).flexDirection === 'column')
      root = card.firstElementChild;
    if (!state.id && root.clientWidth < 260) {
      for (const item of items) item[0] = item[0].replace('Alliance + Defensive pact', 'Alliance + Pact').replace('Defensive pact', 'Def. pact');
    }
    const before = state.marks.get(root);
    put(state, root, items);
    const strip = state.marks.get(root);
    // Styled once: a line that says the same in the same place is the one already there.
    if (strip && strip !== before) {
      strip.style.cssText += ';flex:0 0 auto;align-self:stretch;align-items:center;width:100%;min-width:0;justify-content:' +
        (attacker.tie && !defender.tie ? 'flex-end' : defender.tie && !attacker.tie ? 'flex-start' : 'center');
      for (const chip of strip.children) chip.style.cssText += ';font-size:11px;white-space:normal;text-align:center;max-width:100%';
    }
    if (state.id) {
      const headings = [label(document.body, 'Defenders'), label(document.body, 'Attackers')];
      [defender, attacker].forEach((side, i) => {
        put(state, headings[i], [[side.name + (side.tie ? ' · ' + side.tie : ''),
          side.tie ? (side.tie === 'Defensive pact' ? 'amber' : 'green') : 'gray']]);
      });
    }
  }

  // The navigation also contains Skills and League. Only use the header
  // column containing both the citizenship card and the player's name.
  function profileHost(user) {
    const citizen = label(document.body, 'Citizen since');
    if (!citizen) return null;
    for (let row = citizen.parentElement; row && row !== document.body; row = row.parentElement) {
      if (!label(row, 'League')) continue;
      while (row.parentElement && row.parentElement !== document.body) {
        const column = row.parentElement;
        if (column.querySelector('a[href*="/skills"]')) return null;
        if (label(column, user.username) || column.querySelector('[data-username]')?.dataset.username === user.username)
          return column;
        row = column;
      }
      break;
    }
    return null;
  }

  const warmingRows = (state, now) => state.initial.size < 20 && state.batches < 2 && now < state.warmUntil;

  // Put a short line under the damage inside the name/damage column.
  // Never attach meters to the avatar, which is a second link to the user.
  function fighters(state) {
    const now = Date.now(), columns = new Map();
    // Warm at most the initial ten rows per side, even when the scoreboard
    // fills the viewport. Only visible players are refreshed afterwards.
    const early = new Set();
    const warming = warmingRows(state, now);
    const select = 'a[href*="/user/"],[data-username]';
    let entries;
    try {
      const { data, els } = PageProbes.read('fighters', document, select);
      entries = data.map(({ at, id, rank }) => [els[at], id, rank]);
    } catch { entries = []; }
    if (!entries.length) entries = [...document.querySelectorAll(select)].map(a => [a, linkId(a, profile)]);
    for (const [el, id, rank] of entries) {
      if (!/^[a-f0-9]{24}$/i.test(id) || !el?.textContent.trim() || el.closest('nav,aside,[role="tooltip"]')) continue;
      const box = el.getBoundingClientRect();
      if (!box.width) continue;
      if (warming && rank <= 10 && !state.initial.has(id) && !freshPlayer(id, now)) early.add(id);
      // Visibility controls requests, not the lifetime of an existing row.
      const visible = box.bottom >= 0 && box.top <= innerHeight;
      let column = el.parentElement;
      for (let i = 0; column && i < 5; i++, column = column.parentElement) {
        const style = getComputedStyle(column);
        if (style.flexDirection !== 'column' || column.children.length < 2) continue;
        if (!column.firstElementChild.contains(el) || !/\d/.test(column.children[1].textContent)) continue;
        if (column.clientWidth > 320 || column.clientHeight - (state.marks.get(column)?.offsetHeight || 0) > 90) break;
        columns.set(column, { id, visible });
        break;
      }
    }
    refreshReadings(state, columns, now, early, warming);
  }

  // MU ranks pair an avatar with a linked name. The second line in the
  // name column holds damage and hits. Leave orders and officers alone.
  function muReadings(state) {
    const columns = new Map(), now = Date.now();
    const mu = recent('mu.getById');
    if (mu?._id === state.groupId && Array.isArray(mu.members) && state.muAt !== GameData.at('mu.getById')) {
      state.muAt = GameData.at('mu.getById');
      for (const member of mu.members) remember(member, state.muAt, 'game');
    }
    for (const row of document.querySelectorAll('li')) {
      if (!/^#\d+/.test(row.firstElementChild?.textContent.trim()) || row.closest('nav,aside,[role="tooltip"]')) continue;
      const name = row.lastElementChild, stats = name?.children[1];
      const id = linkId(name?.querySelector('a[href*="/user/"]'), profile);
      if (!id || !stats || linkId(row.firstElementChild.querySelector('a[href*="/user/"]'), profile) !== id) continue;
      const box = row.getBoundingClientRect();
      if (!box.width) continue;
      columns.set(stats, { id, visible: box.bottom >= 0 && box.top <= innerHeight });
    }
    // Fill the first MU page in the same batch, including rows just below
    // the fold. Later refreshes stay limited to visible members.
    const warming = warmingRows(state, now), early = new Set();
    if (warming) {
      for (const { id } of columns.values()) {
        if (!state.initial.has(id) && !freshPlayer(id, now)) early.add(id);
        if (early.size + state.initial.size >= 20) break;
      }
    }
    refreshReadings(state, columns, now, early, warming);
  }

  // The button for the damage left goes over the rows, or with a military
  // unit's other button. A list that isn't laid out in a column takes it
  // further out, where it has a line of its own.
  function placeRanges(state, columns) {
    const { host } = state.ranges;
    if (host.isConnected) return;
    if (state.panel?.isConnected) { state.panel.append(host); return; }
    let list = columns[0];
    while (list && !columns.every(column => list.contains(column))) list = list.parentElement;
    for (; list?.parentElement && list !== document.body; list = list.parentElement) {
      const { display, flexDirection } = getComputedStyle(list.parentElement);
      if (list.clientWidth < 240 || list.matches('li,tr,tbody,ul,ol') || (/flex/.test(display) ? !flexDirection.startsWith('column') : !/block|flow/.test(display))) continue;
      list.before(host);
      return;
    }
  }
  // Reads these players' records again, but for those just read.
  async function refreshPlayers(ids) {
    const at = Date.now(), due = ids.filter(id => !freshPlayer(id, at));
    if (due.length) await readPlayers(due, 'batch');
  }
  // Everyone who has dealt damage in the battle, each on the side they
  // dealt most for, from its rankings. A page is asked for by the rank it
  // starts after, so all of them can be read together. Resolves to { sides
  // (each fighter's, by id), unread (how many each side has on pages that
  // didn't load) }.
  const PAGE = 100;
  async function everyoneIn(battleId) {
    const input = (side, rank) => ({ battleId, dataType: 'damage', type: 'user', side, limit: PAGE, ...(rank ? { cursor: BattleLootCore.cursorAfter(rank) } : {}) });
    const sides = ['defender', 'attacker'];
    const firsts = await Promise.all(sides.map(side => trpc('battleRanking.getRanking', input(side, 0), { fresh: true, retry: true })));
    const rest = firsts.flatMap((page, i) => Array.from({ length: Math.max(0, Math.ceil((page.itemCount || 0) / PAGE) - 1) }, (_, n) => {
      const from = (n + 1) * PAGE;
      return { side: sides[i], from, size: Math.min(PAGE, page.itemCount - from) };
    }));
    const later = await trpcManyValues('battleRanking.getRanking', rest.map(({ side, from }) => input(side, from)), { fresh: true, maxChunk: 10 });
    const most = new Map(), unread = { defender: 0, attacker: 0 };
    const pages = [...firsts.map((page, i) => ({ side: sides[i], page })), ...rest.map((of, i) => ({ ...of, page: later[i] }))];
    for (const { side, page, size } of pages) {
      if (!page) unread[side] += size;
      for (const row of page?.items || [])
        if (!(most.get(row.user)?.value >= row.value)) most.set(row.user, { side, value: row.value });
    }
    return { sides: new Map([...most].sort((a, b) => b[1].value - a[1].value).map(([id, { side }]) => [id, side])), unread };
  }
  async function everyone(state) {
    let unread = {};
    if (state.id) ({ sides: state.sides, unread } = await everyoneIn(state.id));
    else {
      state.sides = new Map((await roster('mu', state.groupId)).map(member => [typeof member === 'string' ? member : member._id, 'member']));
    }
    return { sides: state.sides, unread };
  }

  /** The ranges of the players in the rows, by id: none until they are asked for. */
  function rangesOf(state, columns) {
    if (columns.size < 2 && !state.ranges) return new Map();
    const HOURS = 12 * DamageRules.HOUR;
    const sideOf = id => !state.id ? 'member' : state.sides?.get(id) || (sidesOf.get(state.id) || sidesOf.get(state.round))?.get(id);
    state.ranges ??= DamageRanges.create({
      sides: state.id ? [{ key: 'defender', name: 'Defenders' }, { key: 'attacker', name: 'Attackers' }] : [{ key: 'member', name: 'Members' }],
      everyone: () => everyone(state), refresh: refreshPlayers, side: sideOf, tax: id => marketTax(id, true),
      settle: async () => { if (state.id) { await Promise.all([readRound(state), readHits(state)]); await readBonuses(state); } },
      // A military unit's members are in no battle, so they carry no bonus.
      fighter: id => {
        const saved = players.get(id);
        if (!saved) return null;
        const { username, fight, country, mu, cash, gearValue } = saved.user;
        const side = sideOf(id);
        return { id, name: username, fight, country, side, cash, value: gearValue,
          bonus: state.id ? bonusOf([...state.hits.values()], { id, side, ordered: hasOrder(state, id, side), counted: side && state.bonus?.of({ country, mu, side }) || null }) : 1 };
      },
      periods: now => state.id ? state.standing && DamageOutlook.periods({ ...state.battle, currentRound: state.standing }, DamageView.config(), now)
        : { leader: null, gap: 0, periods: [{ key: 'hours', from: now, to: now + HOURS, end: now + HOURS, marks: [] }] },
      redraw: () => { if (state === current && !document.hidden) draw(state); },
    });
    if (columns.size) placeRanges(state, [...columns.keys()]);
    return state.ranges.show([...new Set([...columns.values()].map(({ id }) => id))]);
  }

  function refreshReadings(state, columns, now, early, warming) {
    const needed = new Set(), ranges = rangesOf(state, columns), inRows = state.ranges?.inRows();
    state.reused = state.visible = 0;
    for (const [column, { id, visible }] of columns) {
      const saved = players.get(id);
      if (visible) {
        state.visible++;
        if (!freshPlayer(id, now)) needed.add(id);
        else if (saved.source === 'game') state.reused++;
      }
      // Keep the last reading across slow or failed batches. The game can
      // recycle a column for a different fighter, so check identity first.
      const mark = state.marks.get(column);
      if (saved) put(state, column, [...(inRows && ranges.has(id) ? [[ranges.get(id), 'range']] : vitals(saved.user)), ...pillItems(saved.user)], true);
      else if (mark?.dataset.fighter === id && mark.parentElement === column) state.used.add(column);
      else continue;
      const reading = state.marks.get(column);
      reading.dataset.fighter = id;
      const stale = !saved || now - saved.at > 60000;
      if (stale !== reading.hasAttribute('data-stale')) {
        reading.toggleAttribute('data-stale', stale);
        reading.style.opacity = stale ? '0.75' : '';
      }
    }
    if (state.loading || state.button?.disabled || document.hidden) return;
    const pending = new Set([...needed, ...early]);
    // Allow one quick catch-up when rows mount separately. Never
    // retry a failed lookup through this shortcut or exceed 20 initial IDs.
    const catchUp = now < state.after;
    if (catchUp && !warming) return;
    const ids = [...pending].filter(id => !catchUp || !state.initial.has(id))
      .slice(0, catchUp ? 20 - state.initial.size : 20);
    if (!ids.length) return;
    state.batches++;
    if (warming) for (const id of ids) state.initial.add(id);
    state.loading = true;
    readPlayers(ids, 'batch', { retry: false })
      .then(read => {
        state.playerError = !read.size;
        if (state !== current || location.pathname !== state.pathname) return;
        if (!document.hidden) draw(state);
      }).catch(() => { state.playerError = true; }).finally(() => {
        state.loading = false;
        state.after = Date.now() + 5000;
      });
  }

  // Group the game's flags and score fills by the battle they actually
  // belong to. Find the smallest shared container, even without an href.
  function markBattles(state) {
    const seen = new Set();
    if (!state.id) for (const a of document.querySelectorAll('a[href*="/battle/"]')) {
      const id = linkId(a, battle), sides = state.rows.get(id);
      if (sides && a.getClientRects().length) {
        markSides(state, a, sides);
        seen.add(id);
      }
    }
    const groups = new Map();
    try {
      const { data, els } = PageProbes.read('battleSides', document, 'img[src*="/flags/"],div[style*="scaleX("]');
      for (const row of data) {
        const el = els[row.at];
        if (!el || seen.has(row.id) || (state.id && row.id !== state.id) || !el.getClientRects().length) continue;
        const group = groups.get(row.id) || { root: el.parentElement, row };
        while (group.root && !group.root.contains(el)) group.root = group.root.parentElement;
        groups.set(row.id, group);
      }
    } catch { /* ordinary country links still work */ }
    for (const [id, { root, row }] of groups) {
      const sides = [state.side(row.attacker), state.side(row.defender)];
      if (!root || root === document.body || !sides.every(s => s._id)) continue;
      markSides(state, root, sides);
      seen.add(id);
    }
    // Some compact cards only show flag images. Require a pair matching
    // a known battle in a single card, never just a flag in the sidebar.
    const flags = new Map();
    for (const el of document.querySelectorAll('img[src*="/flags/"]')) {
      const code = /\/flags\/([^/]+)\.svg/i.exec(el.src)?.[1]?.toLowerCase();
      if (!code || !el.getClientRects().length || el.closest('nav,aside')) continue;
      if (!flags.has(code)) flags.set(code, []);
      flags.get(code).push(el);
    }
    for (const [id, sides] of state.rows) {
      if (seen.has(id) || !sides.some(s => s.tie)) continue;
      const [left, right] = sides.map(s => flags.get(s.code?.toLowerCase()) || []);
      for (const flag of left) {
        let root = flag.parentElement;
        for (let up = 0; root && root !== document.body && up < 9; up++, root = root.parentElement) {
          if (!right.some(other => other !== flag && root.contains(other))) continue;
          if (root.querySelectorAll('img[src*="/flags/"]').length === 2) {
            markSides(state, root, sides);
            seen.add(id);
          }
          break;
        }
      }
    }
    if (state.id && !seen.has(state.id) && state.rows.has(state.id)) {
      markSides(state, document.body, state.rows.get(state.id));
      seen.add(state.id);
    }
    state.cards = seen.size;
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

  const builds = {
    combat: ['War', 'red'], economy: ['Eco', 'green'], mixed: ['Mixed', 'amber'], unknown: ['Unknown', 'gray'],
  };
  function profileItems(user) {
    const [name, colour] = builds[user.build];
    const reset = resetLabel(user.lastReset, cooldown(), Date.now());
    return [...vitals(user), ...pillItems(user), [name + ' build', colour], [reset, reset === 'Respec ready' ? 'green' : 'gray']];
  }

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

  async function roster(type, id, active) {
    if (type === 'mu') {
      const loaded = recent('mu.getById');
      const mu = loaded?._id === id ? loaded : await trpc('mu.getById', { muId: id }, { fresh: true });
      if (!Array.isArray(mu?.members)) throw Error('Missing members');
      return mu.members;
    }
    return pages('user.getUsersByCountry', { countryId: id }, active);
  }

  async function scan(state, button) {
    const active = () => current === state && location.pathname === state.pathname && Player.gate().ok;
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
        const cached = freshPlayer(id, Date.now())?.user;
        const build = cached?.build || skillBuild(row.skills).kind;
        const lastReset = cached?.lastReset !== undefined ? cached.lastReset : row.dates ? row.dates.lastSkillsResetAt ?? null : undefined;
        members.set(id, { build, lastReset });
        if ((!cached && build === 'unknown') || lastReset === undefined) missing.push(id);
      }
      while (missing.length && active()) {
        button.textContent = 'Checking builds · ' + (members.size - missing.length) + '/' + members.size;
        const ids = missing.splice(0, 100), read = await readPlayers(ids, 'roster', { retry: false, concurrency: 1 });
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

  function groupControl(state) {
    if (state.members && !document.hidden && Date.now() >= state.next) timeline(state);
    if (state.panel?.isConnected) return;
    const tab = state.type === 'mu' ? 'members' : 'citizens';
    const base = '/' + state.type + '/';
    const link = [...document.querySelectorAll('a[href*="' + base + '"]')].find(a =>
      a.getClientRects().length && (a.pathname === base + state.groupId + '/' + tab || a.pathname === base + tab ||
        (state.type === 'mu' && a.pathname === base + state.groupId && !a.closest('aside,header'))));
    let row = link || label(document.body, tab === 'members' ? 'Members' : 'Citizens');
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

  // What a country adds to a purchase on the market, in percent; 0 until the countries are here, which are read only with `ask`.
  let countriesRead = null;
  function marketTax(id, ask) {
    const loaded = GameData.get('country.getAllCountries') || countriesRead?.value;
    if (ask && !loaded && !countriesRead) {
      countriesRead = { value: null };
      trpc('country.getAllCountries', {}).then(c => { countriesRead.value = c; }, () => { countriesRead = null; });
    }
    return loaded?.find(c => c._id === id)?.taxes?.market || 0;
  }

  // The player's own fight goes by the bars the game draws, which move as
  // they fight and eat, before their record is read again.
  function ownFight(state) {
    const f = state.user.fight, hp = BarMarks.left('health') ?? f.hp, food = BarMarks.left('hunger') ?? f.bars.food.now;
    if (hp === f.hp && food === f.bars.food.now) return f;
    const had = state.own;
    if (had?.from !== f || had.hp !== hp || had.food !== food)
      state.own = { from: f, hp, food, fight: DamageRules.standing(f, { hp, food }, Date.now()) };
    return state.own.fight;
  }

  function draw(state) {
    state.used = new Set();
    state.templates = null;
    if (state.user) {
      const host = profileHost(state.user), bar = state.damage?.bar, had = bar && document.activeElement === bar;
      put(state, host, profileItems(state.user));
      const mark = state.marks.get(host);
      const cards = host && [...host.children].find(el => label(el, 'Citizen since'));
      if (cards && mark && cards.nextElementSibling !== mark) cards.after(mark);
      if (mark?.isConnected && state.user.fight) {
        state.damage ??= DamageView.create();
        if (mark.nextElementSibling !== state.damage.host) mark.after(state.damage.host);
        // The bar goes under health and food, over the badges. They are drawn anew without it.
        if (mark.children[2] !== state.damage.bar) mark.insertBefore(state.damage.bar, mark.children[2] || null);
        if (had && document.activeElement !== bar) bar.shadowRoot.querySelector('button').focus({ preventScroll: true });
        const own = state.user._id === Player.me()?._id;
        state.damage.show(own ? { ...state.user, own, fight: ownFight(state) } : state.user, ask => marketTax(state.user.country, ask));
      }
    }
    if (state.rows) markBattles(state);
    if (state.id) fighters(state);
    if (state.type === 'mu') muReadings(state);
    for (const [host, mark] of state.marks) {
      if (state.used.has(host)) continue;
      mark.remove();
      state.marks.delete(host);
    }
  }

  function diplomacy(state, [countries, rows], country) {
    const byId = new Map(countries.map(c => [c._id, c]));
    const home = byId.get(country);
    if (!home) throw Error('Missing diplomacy');
    state.complete = Array.isArray(home.defensivePacts) && [...byId.values()].some(c => c.allianceId);
    state.side = id => ({ ...byId.get(id), tie: relation(home, byId.get(id)) });
    const result = new Map();
    for (const row of rows) {
      if (row._id === state.id) {
        state.battle = row;
        state.round = row.currentRound?._id || row.currentRound;
        state.orders = { attacker: new Set(row.attacker?.countryOrders), defender: new Set(row.defender?.countryOrders) };
      }
      const sides = [row.attacker?.country, row.defender?.country].map(state.side);
      if (row._id && sides.every(s => s._id)) result.set(row._id, sides);
    }
    return result;
  }

  async function playerInfo(userId) {
    const now = Date.now(), saved = freshPlayer(userId, now);
    if (saved?.user.fight && Number.isFinite(saved.user.cash)) return saved.user;
    const user = await trpc('user.getUserById', { userId }, { fresh: true });
    if (user?._id !== userId) throw Error('Missing player');
    remember(user, now, 'profile');
    return players.get(userId)?.user || { ...user, fight: null, build: skillBuild(user.skills).kind,
      lastReset: user.dates ? user.dates.lastSkillsResetAt ?? null : undefined };
  }

  async function diplomacyData(state) {
    const countries = recent('country.getAllCountries');
    return Promise.all([
      countries || trpc('country.getAllCountries', {}, { fresh: true }),
      battles(state.id).catch(() => { state.partial = true; return []; }),
    ]);
  }

  function keep() {
    const pathname = location.pathname, match = battle.exec(pathname);
    const user = profile.exec(pathname)?.[1] || (/^\/me\/?$/.test(pathname) && Player.me()?._id);
    const me = Player.me();
    const group = /^\/(country|mu)(?:\/([a-f0-9]{24}))?(?:\/(?:citizens|members))?\/?$/i.exec(pathname);
    const groupId = group && (group[2] || me?.[group[1]]);
    if ((!match && !user && !groupId) || !me || !Player.gate().ok) return clear();
    const key = [pathname, me._id, me.country, groupId].join(' ');
    if (current?.key !== key) {
      clear();
      current = { key, pathname, groupId, type: group?.[1], id: match?.[1], marks: new Map(), after: 0,
        initial: new Set(), hits: new Map(), hitsAfter: 0, bonusAfter: 0, roundAfter: 0, batches: 0, warmUntil: Date.now() + 15000 };

    }
    const state = current;
    if (groupId) {
      groupControl(state);
      if (state.type === 'mu' && !document.hidden) draw(state);
      return;
    }
    if (user && freshPlayer(user, Date.now())) state.user = players.get(user).user;
    if (!document.hidden) { draw(state); if (state.id && state.ranges?.read()) { readHits(state); readBonuses(state); readRound(state); } }
    if (document.hidden || state.busy || Date.now() < state.next) return;
    state.busy = true;
    state.partial = false;
    const load = user ? playerInfo(user) : diplomacyData(state);
    load.then(result => {
      if (current !== state || location.pathname !== pathname) return;
      if (user) state.user = result;
      else state.rows = diplomacy(state, result, me.country);
      state.failed = false;
      draw(state);
    }).catch(() => {
      if (current !== state || location.pathname !== pathname) return;
      state.failed = true;
      state.rows = state.user = null;
      draw(state);
    }).finally(() => {
      state.busy = false;
      state.next = Date.now() + (user ? 15000 : 60000);
    });
  }
  function report() {
    if (!current) return 'inactive';
    if (current.groupId) return [current.button?.textContent || 'Waiting for roster tabs', current.playerError && 'player lookup failed', current.ranges?.report()].filter(Boolean).join(' · ');
    if (current.failed) return 'lookup failed';
    return [current.user ? 'profile' : (current.cards || 0) + ' battle cards',
      current.id && current.visible + ' fighter rows', current.id && current.batches + ' player batches', current.id && current.reused + ' from game', current.playerError && 'player lookup failed',
      current.id && current.hits.size + ' hits read', current.bonus && 'bonus ' + (current.uncounted ? 'unavailable' : 'counted'), current.ranges?.report(), current.damage && 'damage: ' + current.damage.report(),
      current.rows && current.rows.size + ' API battles',
      current.marks.size + ' marks', current.templates && current.templates.size + ' native bars',
      current.partial ? 'battle API unavailable' : '', current.busy ? 'loading' : ''].filter(Boolean).join(' · ');
  }
  return { keep, readings, relation, report, pillLabel, bonusOf, resetLabel, breakdown, availability };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = BattleIntel;
