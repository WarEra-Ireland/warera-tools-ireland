/*
 *  WHAT IS SAID OF A PLAYER ON THE GAME'S PAGE
 *  A player's reading as marks in the game's own look: health and food as
 *  bars, a pill's timer and badges. This module makes them and fits them to
 *  the room there is; who says it where is the business of the modules
 *  that know the places (RowReadings, ProfileReadings, BattleTies).
 *
 *  What a mark says is a list of items, in plain data:
 *    [label, colour]                    a badge, or in a row a pill's timer
 *    [label, colour, fraction, skill]   'health' or 'hunger' as a bar
 *    [range, 'range']                   a row's damage left (DamageRanges)
 */
const ReadingMarks = (() => {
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

  function pillItems(user) {
    const label = pillLabel(user, Date.now());
    return label ? [[label, label.startsWith('Buff') ? 'green' : 'red']] : [];
  }

  /** When the clock alone changes what a pill's timer says: Infinity with none running. */
  function pillTurns(user, now) {
    const ends = ['buffEndAt', 'debuffEndAt'].map(key => new Date(user?.buffs?.[key] ?? NaN).getTime()).filter(end => end > now);
    return Math.min(Infinity, ...ends.map(end => end - (Math.ceil((end - now) / 60000) - 1) * 60000));
  }

  function vitals(user) {
    const values = readings(user);
    return ['health', 'hunger'].map((key, i) => {
      const skill = user.skills?.[key];
      return [values[i], i ? 'amber' : 'red', skill?.currentBarValue / skill?.total, key];
    });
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

  // --- The player's own bars, as the pattern ---

  // The viewer's own health and food as the game draws them: a fill each, by skill. Their track, icon and type are copied, never
  // their numbers, refill countdown, marks or ids. `sign` is what of them the marks depend on.
  let native = null, sign = '';
  function lookAtBars() {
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
    const before = sign;
    native = found;
    sign = JSON.stringify([...found].map(([key, f]) => [key, f.className, f.parentElement.clientHeight, !!f.parentElement.parentElement.querySelector('svg')]));
    return sign !== before;
  }
  /** What the marks copy, as text that changes when that does: part of what a mark with bars is wanted to be. */
  function pattern() {
    if (!native || [...native.values()].some(fill => !fill.isConnected)) lookAtBars();
    return sign;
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
    // The game gives its bars their height by a padding, which would be taken off ours.
    shell.style.cssText += ';padding:0;position:relative;display:flex;flex:1 1 98px;min-width:0;width:100%;max-width:175px;align-items:center;';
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
      if (tag.offsetWidth > spare) hoursOnly(timer);
      if (tag.offsetWidth <= spare) {
        tag.style.cssText += ';position:absolute;right:0;bottom:100%;height:16px';
        mark.style.cssText += ';--health:42px;--hunger:35px';
        return;
      }
    }
    if (mark.scrollWidth > width || tag.offsetWidth + (small ? 72 : 150) > width)
      hoursOnly(timer);
    if (mark.scrollWidth > width) mark.style.cssText += ';gap:2px;--icon-gap:1px;font-size:11px';
    if (mark.scrollWidth > width) mark.style.fontSize = '10px';
  }

  // --- The marks ---

  const plain = (tag, css) => { const el = document.createElement(tag); el.style.cssText = css; return el; };
  const LINE = 'max-width:100%;margin-block:2px;pointer-events:none;letter-spacing:normal;text-transform:none;gap:3px;display:flex;flex-wrap:wrap;';

  /** Badges in a line, for `items` that are only these. `each`: more declarations for every badge. */
  function badges(mark, items, { line = '', each = '' } = {}) {
    mark.style.cssText = `${LINE}justify-content:center;${line}`;
    mark.replaceChildren(...items.map(([label, colour]) => Object.assign(plain('span', GameLook.badge(colour, true) + each), { textContent: label })));
  }

  /**
   * A profile's marks: health and food as bars, then the badges. `bar`, an
   * element of the caller's, goes between the two. It is never taken off
   * the page here, so what has the focus in it keeps it.
   */
  function profile(mark, items, bar) {
    mark.style.cssText = `${LINE}width:min(244px,100%);justify-content:flex-start;gap:4px;align-self:flex-start;margin-top:4px;`;
    for (const el of [...mark.children]) if (el !== bar) el.remove();
    if (bar && bar.parentElement !== mark) mark.append(bar);
    for (const [label, colour, fraction, skill] of items) {
      if (!skill) { mark.append(Object.assign(plain('span', GameLook.badge(colour, true)), { textContent: label })); continue; }
      const own = meter(native.get(skill), label, colour, fraction);
      own.style.flexBasis = 'calc(50% - 2px)';
      mark.insertBefore(own, bar || null);
    }
  }

  // A pill's icon and time, `5h12m`: { tag, timer (the time's element) }.
  function pillTag(label, colour) {
    const tag = plain('span', `display:flex;align-items:center;justify-content:flex-start;font-variant-numeric:tabular-nums;gap:2px;font-size:10px;line-height:11px;font-weight:var(--app-font-weight,600);${GameLook.stroke}color:${GameLook.schemes[colour].text}`);
    const timer = document.createElement('span');
    tag.setAttribute('aria-label', label);
    timer.textContent = label.split(' in ')[1].replace(' 0m', '').replace(' ', '');
    tag.append(markIcon(colour), timer);
    return { tag, timer };
  }
  const hoursOnly = timer => { timer.textContent = timer.textContent.replace(/h.*/, 'h'); };

  /**
   * One line in a list's row: in a battle's (`battle`) or in a military
   * unit's. The mark must be in its place already, as it is fitted to it.
   */
  function row(mark, items, battle) {
    const host = mark.parentElement, range = items[0][1] === 'range', bars = battle && !range;
    mark.style.cssText = bars ? 'display:flex;position:relative;width:210px;max-width:100%;align-items:center;align-self:flex-start;'
        + `pointer-events:none;white-space:nowrap;font-weight:var(--app-font-weight,600);line-height:1;font-variant-numeric:tabular-nums;${GameLook.stroke}`
      : 'display:grid;grid-template-columns:calc(13px + 3ch) calc(13px + 2ch);grid-auto-flow:column;grid-auto-columns:max-content;font-size:10px;font-weight:var(--app-font-weight,600);column-gap:5px;align-items:center;align-self:flex-start;pointer-events:none;white-space:nowrap;line-height:11px;font-variant-numeric:tabular-nums'
        + (battle ? '' : ';align-self:center;margin-left:10px;flex-shrink:0')
        // The game's rows have a fixed height, with room for one line of ours: a
        // range takes that of the health and food it is worked out from. All
        // are as wide, for their bars to be told apart.
        + (range ? ';grid-template-columns:minmax(0,1fr) max-content;grid-auto-flow:row;width:100px;max-width:100%' : '');
    mark.replaceChildren();
    let timer = null, figure = null;
    for (const [label, colour, fraction, skill] of items) {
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
      } else if (!skill) {
        const pill = pillTag(label, colour);
        timer = pill.timer;
        mark.append(pill.tag);
      } else if (bars) mark.append(fighterBar(native.get(skill), label, fraction, skill));
      else {
        // The game's glyph, without the dimmed state of the viewer's own.
        const icon = skillIcon(native.get(skill)), name = skill === 'health' ? 'HP' : 'Food', count = label.split(' ').pop().split('/')[0];
        const tag = plain('span', `display:flex;align-items:center;justify-content:flex-start;font-variant-numeric:tabular-nums;gap:2px;font-size:10px;line-height:11px;font-weight:var(--app-font-weight,600);${GameLook.stroke}color:${skill === 'health' ? '#98ceb1' : '#ecada2'}`);
        tag.setAttribute('aria-label', name + ' ' + count);
        if (icon) { icon.style.color = 'inherit'; icon.style.fontSize = '11px'; }
        tag.append(icon || name + ' ', count);
        mark.append(tag);
      }
    }
    // A timer too wide for the row keeps its hours. In a unit's the game's own figures give way first, onto a second line.
    const figures = battle || host.firstElementChild === mark ? [] : [...host.firstElementChild.children].map(el => el.getBoundingClientRect().top);
    if (bars) fitFighterBars(mark, timer);
    else if (timer && (figures.some(top => top > figures[0] + 5) || host.scrollWidth > host.clientWidth || figure?.scrollWidth > figure?.clientWidth)) hoursOnly(timer);
  }

  /** Whether something of the game's page can be seen, and isn't in its menus. Reads the page's layout. */
  const inSight = el => !el.closest('nav,aside,[data-intel],[aria-hidden="true"]') && el.getClientRects().length > 0;

  return { icon: markIcon, readings, pillLabel, pillItems, pillTurns, vitals, lookAtBars, pattern, badges, profile, row, inSight };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = ReadingMarks;
