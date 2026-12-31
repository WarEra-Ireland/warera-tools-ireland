// Loaded before every tool.
/*
 *  Every external API the site touches goes through one Cloudflare Worker,
 *  and WORKER_BASE is the only place its origin is configured — the route
 *  constants below and each tool's own Worker URLs all derive from it.
 *
 *  On localhost it points at `wrangler dev` (worker/README.md) so local work
 *  runs on a development API key instead of production's quota. Aim a page
 *  at a different Worker with ?proxy=<origin>, before or inside the hash:
 *  #advisor?proxy=https://warera-proxy.0x5ca1ab1e.workers.dev
 *  Nothing is stored: view-router.js moves a hash ?proxy= in front of the '#',
 *  where every hash rewrite keeps it, so the override lasts exactly as long
 *  as it is in the address bar. Deleting it reloads the page without it.
 *
 *  The param is `proxy`, not `worker`: in this game a "worker" reads as a
 *  player, so ?worker=<username> is an easy thing to type by mistake. Anything that isn't an http(s) URL is ignored
 *  with a console warning.
 */
const WORKER_PROD = 'https://warera-proxy.0x5ca1ab1e.workers.dev';
const WORKER_BASE = (() => {
  const isProxyUrl = v => {
    try {
      const { protocol } = new URL(v);
      return protocol === 'http:' || protocol === 'https:';
    } catch { return false; }
  };

  const hashQuery = location.hash.split('?')[1] || '';
  const raw = new URLSearchParams(hashQuery).get('proxy')
           || new URLSearchParams(location.search).get('proxy');
  if (raw && isProxyUrl(raw)) return raw.replace(/\/+$/, '');
  if (raw) console.warn(`ignoring ?proxy=${raw} — not an http(s) URL`);
  return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)
    ? 'http://localhost:8787'
    : WORKER_PROD;
})();

const API_BASE         = `${WORKER_BASE}/trpc`;
const GAME_BASE        = 'https://app.warera.io';

// The game colours a company by its product's rarity (gameConfig
// items[code].rarity): gray, green, blue, purple, yellow, red. The
// --tr-<rarity> colours live in styles.css.
const RARITY_TIERS = ['common', 'uncommon', 'rare', 'epic', 'legendary', 'mythic'];
const rarityColour = rarity => RARITY_TIERS.includes(rarity) ? `var(--tr-${rarity})` : 'var(--muted)';

// The goods a company can make, by item code: the game's English name, the
// picture in images/ and an emoji for when it fails to load.
const ITEMS = {
  cookedFish: { name: 'Cooked Fish',      file: 'cookedFish.webp', fb: '🍣' },
  steak:      { name: 'Steak',            file: 'steak.webp',      fb: '🥩' },
  bread:      { name: 'Bread',            file: 'bread.webp',      fb: '🍞' },
  fish:       { name: 'Fish',             file: 'fish.webp',       fb: '🐟' },
  livestock:  { name: 'Livestock',        file: 'livestock.webp',  fb: '🐄' },
  grain:      { name: 'Grain',            file: 'grain.webp',      fb: '🌾' },
  cocain:     { name: 'Pill',             file: 'cocain.webp',     fb: '💊' },
  coca:       { name: 'Mysterious Plant', file: 'coca.webp',       fb: '🌿' },
  heavyAmmo:  { name: 'Heavy Ammo',       file: 'heavyAmmo.webp',  fb: '💥' },
  ammo:       { name: 'Ammo',             file: 'ammo.webp',       fb: '🔫' },
  lightAmmo:  { name: 'Light Ammo',       file: 'lightAmmo.webp',  fb: '•' },
  lead:       { name: 'Lead',             file: 'lead.webp',       fb: '⚫' },
  steel:      { name: 'Steel',            file: 'steel.webp',      fb: '🏗️' },
  iron:       { name: 'Iron',             file: 'iron.webp',       fb: '⛓️' },
  concrete:   { name: 'Concrete',         file: 'concrete.webp',   fb: '🧱' },
  limestone:  { name: 'Limestone',        file: 'limestone.webp',  fb: '🪨' },
  oil:        { name: 'Oil',              file: 'oil.webp',        fb: '⛽' },
  petroleum:  { name: 'Petroleum',        file: 'petroleum.webp',  fb: '🛢️' },
  paper:      { name: 'Paper',            file: 'paper.webp',      fb: '📄' },
  wood:       { name: 'Wood',             file: 'wood.webp',       fb: '🪵' },
};

/** A product's picture in its box, or its emoji if the picture doesn't load. */
function iconBox(code) {
  const it = ITEMS[code];
  return `<div class="icon-box">${it
    ? `<img src="images/${it.file}" alt="" onerror="this.outerHTML='<span class=\\'fallback\\'>${it.fb}</span>'">`
    : '<span class="fallback">📦</span>'}</div>`;
}

const cap = (x) => x ? x[0].toUpperCase() + x.slice(1) : x;
const count = (x) => Figures.num(Math.round(x));
const money = (x, d = 2) => x == null ? '—' : `${x < 0 ? '−' : ''}₿${Figures.num(Math.abs(x), d)}`;

// Skills and the stats gear adds to them, by the game's names.
const SKILL_LABEL = {
  attack: 'Attack', precision: 'Precision', criticalChance: 'Critical chance', criticalDamages: 'Critical damage',
  armor: 'Armor', dodge: 'Dodge', health: 'Health', hunger: 'Hunger', lootChance: 'Loot chance', stamina: 'Stamina',
  energy: 'Energy', production: 'Production', companies: 'Companies', management: 'Management',
};

// The unit league's 16 divisions, by `division` index (game config order).
const LEAGUE_DIVISIONS = [
  'Bronze III', 'Bronze II', 'Bronze I', 'Silver III', 'Silver II', 'Silver I',
  'Gold III', 'Gold II', 'Gold I', 'Platinum III', 'Platinum II', 'Platinum I',
  'Diamond III', 'Diamond II', 'Diamond I', 'Master',
];

// Ireland's country ID: the country a blank username box means, and Battle
// Orders' country.
const IRELAND_COUNTRY_ID = '6813b6d446e731854c7ac7fe';

// The Emerald Accord. The personal tools are open to citizens of its member
// countries, read live (allianceMembers), so joins and departures need no code.
const ALLIANCE_ID = '6a935ce802f2f04bc1213e54';
const ALLIANCE_NAME = 'The Emerald Accord';

// --- Build label from skill points ---
// What a player spent their skill points on, shared by
// Battle Intel and the MU tool so both label a player the same way. Energy
// pays for self-work, hiring and training, so it is economy. Loot chance
// counts for neither side, and a player with fewer than
// BUILD_MIN_POINTS points in either list gets no label. Only `level` (points
// spent) counts: on health and hunger, `total` is the bar's size.
const BUILD_ECONOMY_SKILLS = ['energy', 'companies', 'production', 'management'];
const BUILD_COMBAT_SKILLS  = ['health', 'hunger', 'attack', 'precision',
                              'criticalChance', 'criticalDamages', 'armor', 'dodge'];
const BUILD_COMBAT_PCT  = 70;  // combat share of (combat + economy) at or above: combat
const BUILD_ECONOMY_PCT = 30;  // at or below: economy; in between: mixed
const BUILD_MIN_POINTS  = 5;

/**
 * @param {object} skills  A profile's `skills` (getUserLite / getUserById).
 * @returns {{kind: 'combat'|'economy'|'mixed'|'unknown', ratio: number|null}}
 *   `ratio` is the combat share in percent, null when unknown.
 */
function skillBuild(skills) {
  const points = keys => keys.reduce((sum, key) => {
    const level = skills?.[key]?.level;
    return sum + (typeof level === 'number' && level > 0 ? level : 0);
  }, 0);
  const combat = points(BUILD_COMBAT_SKILLS);
  const economy = points(BUILD_ECONOMY_SKILLS);
  if (combat + economy < BUILD_MIN_POINTS) return { kind: 'unknown', ratio: null };
  const ratio = (combat / (combat + economy)) * 100;
  if (ratio >= BUILD_COMBAT_PCT) return { kind: 'combat', ratio };
  if (ratio <= BUILD_ECONOMY_PCT) return { kind: 'economy', ratio };
  return { kind: 'mixed', ratio };
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
/*
 *  Recently loaded players, shared by every tool with a username box.
 *  One unbounded list in localStorage, most recent first, deduped
 *  case-insensitively. Tools call remember() only with a verified, canonical
 *  username, so typos never land here. Each chip row shows the first SHOWN
 *  names behind a "+N more" toggle; Clear all appears once the whole list is
 *  showing and asks for a second click. Every mounted row re-renders when the
 *  list changes, in this tab or another. Storage failures degrade to no chips.
 *
 *  The list is the only record of players: its first name is the active
 *  player, which the router loads into a tool opened without ?u=. Removing
 *  the active player (or Clear all) marks nobody active until the next load,
 *  drops ?u= from the URL and reloads, so every tool comes back empty.
 */
const RecentPlayers = (() => {
  const KEY = 'warera:recent-players';
  // Set when the active player is removed; the next remember() clears it.
  const NONE_KEY = 'warera:recent-players:none-active';
  const SHOWN = 5;
  // Per-tool lists from before the list was shared; merged once, then dropped.
  const LEGACY = ['stg', 'dash', 'wm', 'dp', 'dpd', 'tr'].map(p => `${p}:recent-usernames`);
  const mounts = new Map();   // chip row element → { expanded }

  const parse = raw => {
    try { const a = JSON.parse(raw || '[]'); return Array.isArray(a) ? a.filter(x => typeof x === 'string' && x.trim()) : []; }
    catch { return []; }
  };
  const dedupe = list => {
    const seen = new Set();
    return list.filter(u => { const k = u.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  };
  function write(list) {
    try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* storage off */ }
  }
  function read() {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw != null) return parse(raw);
      const merged = dedupe(LEGACY.flatMap(k => parse(localStorage.getItem(k))));
      write(merged);
      LEGACY.forEach(k => localStorage.removeItem(k));
      localStorage.removeItem('warera:last-loaded-account');   // replaced by active()
      return merged;
    } catch { return []; }
  }
  function render(el) {
    const list = read();
    const state = mounts.get(el);
    el.classList.toggle('hidden', !list.length);
    if (!list.length) { el.innerHTML = ''; return; }
    const hidden = state.expanded ? 0 : Math.max(0, list.length - SHOWN);
    const chips = list.slice(0, list.length - hidden).map(u => {
      const s = escapeHtml(u);
      return `<span class="stg-recent-chip"><button type="button" class="stg-recent-pick" data-recent-pick="${s}">${s}</button><button type="button" class="stg-recent-del" data-recent-del="${s}" aria-label="Remove ${s} from recent players" title="Remove">×</button></span>`;
    }).join('');
    const toggle = list.length > SHOWN
      ? `<button type="button" class="stg-recent-more" data-recent-toggle aria-expanded="${state.expanded}">${hidden ? `+${hidden} more` : 'Show less'}</button>`
      : '';
    const clear = hidden ? '' : '<button type="button" class="stg-recent-clear" data-recent-clear>Clear all</button>';
    el.innerHTML = '<span class="stg-recent-label">Recent:</span>' + chips + toggle + clear;
  }
  const refresh = () => mounts.forEach((_, el) => render(el));
  function remember(name) {
    const u = (name || '').trim();
    if (!u) return;
    write([u, ...read().filter(x => x.toLowerCase() !== u.toLowerCase())]);
    try { localStorage.removeItem(NONE_KEY); } catch { /* storage off */ }
    refresh();
  }
  /** The active player: the most recent one, unless it was removed since. */
  function active() {
    try { if (localStorage.getItem(NONE_KEY)) return ''; } catch { /* storage off */ }
    return read()[0] || '';
  }
  const urlPlayer = () => hashParams().get('u') || new URLSearchParams(location.search).get('u') || '';
  // Mark nobody active, take ?u= out of the URL and reload: every tool then
  // starts empty, without each needing its own way to unload a player.
  function unload() {
    try { localStorage.setItem(NONE_KEY, '1'); } catch { /* storage off */ }
    const [view, hq = ''] = location.hash.split('?');
    const hp = new URLSearchParams(hq);
    const sp = new URLSearchParams(location.search);
    hp.delete('u');
    sp.delete('u');
    const search = sp.toString() ? `?${sp}` : '';
    const hash = view + (hp.toString() ? `?${hp}` : '');
    history.replaceState(history.state, '', location.pathname + search + hash);
    location.reload();
  }
  function forget(name) {
    const match = u => u.toLowerCase() === name.toLowerCase();
    // Showing in this page means loaded: the active one, or the one in the URL.
    const loaded = match(active()) || match(urlPlayer());
    write(read().filter(x => !match(x)));
    if (loaded) unload(); else refresh();
  }
  function clear() {
    const loaded = active() || urlPlayer();
    write([]);
    if (loaded) { unload(); return; }
    mounts.forEach(state => { state.expanded = false; });
    refresh();
  }
  /** Render the chips into el and keep them current; onPick(username) loads one. */
  function mount(el, onPick) {
    if (!el || mounts.has(el)) return;
    const state = { expanded: false };
    mounts.set(el, state);
    el.addEventListener('click', e => {
      const del = e.target.closest('[data-recent-del]');
      if (del) { forget(del.dataset.recentDel); return; }
      if (e.target.closest('[data-recent-toggle]')) { state.expanded = !state.expanded; render(el); return; }
      const clr = e.target.closest('[data-recent-clear]');
      if (clr) {
        // First click arms it; the second clears.
        if (clr.dataset.armed) { clear(); return; }
        clr.dataset.armed = '1';
        clr.textContent = 'Clear all?';
        return;
      }
      const pick = e.target.closest('[data-recent-pick]');
      if (pick) onPick(pick.dataset.recentPick);
    });
    // Moving away disarms Clear all.
    const disarm = e => {
      const clr = e.target.closest?.('[data-recent-clear][data-armed]');
      if (clr) { delete clr.dataset.armed; clr.textContent = 'Clear all'; }
    };
    el.addEventListener('mouseout', disarm);
    el.addEventListener('focusout', disarm);
    render(el);
  }
  window.addEventListener('storage', e => { if (e.key === KEY || e.key === null) refresh(); });
  return { remember, mount, active };
})();

/*
 *  Browser crypto (crypto.subtle, crypto.randomUUID) exists only on a secure
 *  page: https://, or http:// on localhost. Plain http:// on any other
 *  address (a LAN or tailnet IP, say) withholds it, and the tool would fail
 *  with a bare TypeError. Returns what to tell the user, or null when the
 *  page is secure. `what` starts the sentence: 'Unlocking this tool'.
 */
function insecurePageMessage(what) {
  if (window.isSecureContext) return null;
  return `${what} needs a secure page: open it over https:// or on localhost. Plain http:// on any other address turns off the browser encryption it relies on.`;
}

function fmtNum(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Figures.num(v, 0);
  return String(v);
}
function fmt(v, dp = 2) {
  return isFinite(v) ? Figures.num(v, 0, dp) : '0';
}
function flag(code) {
  if (!code || code.length !== 2) return '🌐';
  return code.toUpperCase().split('').map(c =>
    String.fromCodePoint(c.charCodeAt(0) - 65 + 0x1F1E6)
  ).join('');
}
function formatDuration(ms) {
  if (!isFinite(ms) || ms <= 0) return 'expired';
  const totalSec = Math.floor(ms / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${Math.max(m, 1)}m`;
}
/** A time gone by in its largest unit, rounded down: "<1m", "40m", "1h", "2d". */
function shortDuration(ms) {
  return ms < 60_000 ? '<1m' : formatDuration(ms).split(' ')[0];
}
function formatDate(v) {
  if (!v) return null;
  const d = new Date(v);
  if (isNaN(d)) return null;
  return Figures.day(d, { year: 'numeric', timeZone: 'UTC' });
}

/**
 * A player's or unit's picture in a `cls` element, or the first letter of
 * its name when there is none or it doesn't load.
 */
function avatarHtml(cls, name, url) {
  const initial = escapeHtml((name || '?').slice(0, 1).toUpperCase());
  if (!/^https?:\/\//.test(url || '')) return `<span class="${cls}">${initial}</span>`;
  return `<span class="${cls}" data-initial="${initial}"><img src="${escapeHtml(url)}" alt="" onerror="this.parentElement.textContent=this.parentElement.dataset.initial"></span>`;
}

/*
 *  Hash routing. A route lives in the fragment as #view?params (see
 *  view-router.js). The page's real query string (?bypass=1, ?proxy=…) sits
 *  before the fragment and has to stay there, so writes rebuild the whole
 *  URL rather than appending location.search after the hash.
 *  Neither pushState nor replaceState fires hashchange, so a tool can call
 *  writeHash from inside activate() without looping. A bypass=1 in the hash
 *  is kept, so the alliance gate still sees it after a tool rewrites its
 *  route.
 *
 *  Browser history: a step the player takes to another tab, view, player or
 *  detail is written with { push: true }, so Back returns to where they were;
 *  Back and Forward then fire hashchange and the router activates the tool
 *  with that entry's params. Everything else (a name's proper spelling,
 *  defaults filled in, a refresh, a recalculation, a sort or filter in place)
 *  rewrites the entry on show, which keeps its history.state.
 */
function hashParams() {
  return new URLSearchParams(location.hash.split('?')[1] || '');
}

function writeHash(view, params, { push = false, state = null } = {}) {
  params = new URLSearchParams(params || '');
  if (hashParams().get('bypass') === '1') params.set('bypass', '1');
  const qs = params.toString();
  const hash = qs ? `#${view}?${qs}` : `#${view}`;
  if (location.hash === hash) return;
  const url = location.pathname + location.search + hash;
  if (push) history.pushState(state, '', url);
  else history.replaceState(history.state, '', url);
}

/*
 *  The way back up from a detail opened over a list, a dialog over a page, or
 *  a page linked from another. Each history entry counts how many steps up
 *  each of those is (history.state.up), so the page's own Close or Back goes
 *  to the entry it was opened from. Adding an entry there instead would leave
 *  the browser's Back reopening what was just closed.
 */
const HistoryTrail = (() => {
  // Browsers keep 50 entries: a way up longer than that may have lost its top.
  const LONGEST = 45;
  let climbing = false;
  window.addEventListener('popstate', () => { climbing = false; });
  const stepsUp = name => {
    const n = history.state?.up?.[name];
    return n > 0 && n <= LONGEST ? n : 0;
  };
  return {
    // Whether the entry on show was opened from a `name` that is still there.
    has: name => stepsUp(name) > 0,
    // The state for a new entry one step on from this one. `open`: what this
    // step opens (the entry on show is its way up). `label` names the page a
    // linked one was opened from, for as long as the way back to it is kept.
    next(open) {
      const up = {};
      for (const [name, n] of Object.entries(history.state?.up || {})) up[name] = n + 1;
      if (open) up[open] = 1;
      return { up, label: history.state?.label };
    },
    // Goes to the entry `name` was opened from; false when there is none (the
    // page was opened by a link). A second press while it goes does nothing.
    climb(name) {
      if (climbing) return true;
      const n = stepsUp(name);
      if (!n) return false;
      climbing = true;
      setTimeout(() => { climbing = false; }, 1000);
      history.go(-n);
      return true;
    },
  };
})();

/**
 * Read the bypass flag from the URL. Lifts the alliance gate
 * for admin/debugging. Works whether the param sits inside the hash
 * (e.g. #clockin?u=foo&bypass=1) or before it (?bypass=1#clockin).
 */
function hasBypassFlag() {
  return hashParams().get('bypass') === '1'
      || new URLSearchParams(location.search).get('bypass') === '1';
}

/**
 * Member country IDs of an alliance record (alliance.getById). A suspended
 * member counts as outside the alliance.
 *
 * @param {?Object} alliance The alliance record.
 * @returns {Set<string>} Country IDs of the members in good standing.
 */
function allianceMemberIds(alliance) {
  return new Set((alliance?.memberCountries || [])
    .filter(m => m?.country && !m.suspended)
    .map(m => m.country));
}

let _allianceMembers = null;

/**
 * The alliance's member country IDs, fetched on first use and shared by
 * every tool on the page, so a page load asks once. A failed fetch is
 * forgotten, so the next call asks again.
 *
 * @returns {Promise<Set<string>>}
 */
function allianceMembers() {
  if (!_allianceMembers) {
    _allianceMembers = trpc('alliance.getById', { allianceId: ALLIANCE_ID }, { retry: true })
      .then(allianceMemberIds)
      .catch(err => { _allianceMembers = null; throw err; });
  }
  return _allianceMembers;
}

/**
 * The alliance gate on personal tools. Lets a citizen of a member country
 * through and returns their home country; throws a friendly error for anyone
 * else. ?bypass=1 lifts the check and returns the player's own country,
 * whatever it is. A player with no country, or a failed member lookup, is
 * let through (with a console warning for the lookup), since the gate can't
 * tell either way.
 *
 * @param {Object} user A user record with `country` and `username`.
 * @returns {Promise<{countryId: ?string, country: ?Object}>} The home country's
 *   ID and its country.getCountryById record (name, code, taxes), or nulls
 *   when unknown. The record is null when its own lookup failed.
 */
async function checkAlliance(user) {
  const countryId = user?.country ?? null;
  if (countryId == null) return { countryId: null, country: null };
  const [members, country] = await Promise.all([
    hasBypassFlag() ? null : allianceMembers().catch(err => {
      console.warn('[alliance] member lookup failed; letting the player through', err);
      return null;
    }),
    trpc('country.getCountryById', { countryId }, { retry: true }).catch(() => null),
  ]);
  if (members && !members.has(countryId)) {
    const where = country?.name ? `a citizen of ${theCountry(country.name)}` : 'not a citizen of a member country';
    throw new Error(`This tool is for citizens of ${ALLIANCE_NAME}'s member countries. "${user.username}" is ${where}.`);
  }
  return { countryId, country };
}

/** The home country's name for text, from checkAlliance's result: "your country" when unknown. */
const homeCountryName = home => home?.country?.name || 'your country';

// The country a blank username box means in Military Units and the Donation
// Draw, in checkAlliance's shape: known without a lookup.
const IRELAND_HOME = Object.freeze({
  countryId: IRELAND_COUNTRY_ID,
  country: Object.freeze({ _id: IRELAND_COUNTRY_ID, name: 'Ireland', code: 'ie' }),
});

/**
 * The country of a tool that runs with or without a player: Ireland for a
 * blank name, else the named player's, behind the alliance gate. Those tools
 * name the country, so its record is asked for again when the gate's own
 * lookup failed, and a country that still has no name is an error.
 *
 * @param {string} username As typed; '' for none.
 * @param {{task: string, onProgress?: Function}} opts `task` ends the error
 *   for a player with no citizenship ("there's no country to <task>");
 *   `onProgress` goes to findPlayer.
 * @returns {Promise<{home: {countryId: string, country: Object}, username: string}>}
 *   The country, and the player's name as the game spells it ('' for none).
 */
async function resolveHomeCountry(username, { task, onProgress = null }) {
  if (!username) return { home: IRELAND_HOME, username: '' };
  const { user, home } = await findPlayer(username, { onProgress });
  if (!home.countryId) throw new Error(`"${user.username}" has no citizenship, so there's no country to ${task}.`);
  home.country ??= await trpc('country.getCountryById', { countryId: home.countryId }, { retry: true });
  if (!home.country?.name) throw new Error(`Couldn't load the country of "${user.username}". Wait a few seconds and try again.`);
  return { home, username: user.username };
}

/**
 * A country's name as it reads mid-sentence: "the United States", but
 * "Ireland". Use the bare name where it works as an adjective ("Ireland
 * unit", "United States roster").
 */
function theCountry(name) {
  return /^(United |Netherlands|Philippines|Czech Republic|Dominican Republic|Central African Republic|Democratic Republic|Republic of|Bahamas|Gambia|Maldives|Marshall Islands|Solomon Islands|Comoros|Seychelles)/.test(name || '')
    ? `the ${name}` : name;
}

/*
 *  Transient errors are worth retrying. Covers raw HTTP 5xx plus proxy
 *  responses that embed an upstream 5xx in the message body, and 429.
 *
 *  A 429 is one because the limit is per API token, shared by every visitor
 *  the Worker proxies for; _retryDelayMs() waits it out.
 */
function isTransientError(err) {
  if (err?.network || err?.timeout) return true;
  if (err && (err.status === 429 || (err.status >= 500 && err.status < 600))) return true;
  // dataError()s keep the technical text in .detail; their message is for players.
  const msg = `${err?.message || ''} ${err?.detail || ''}`.toLowerCase();
  return /http (429|50[234])|no available server|timed? ?out|fetch failed|network ?error/.test(msg);
}

/*
 *  How long to wait before retrying, in ms, or null to stop trying.
 *
 *  A rate-limited response tells us exactly how long to wait, so prefer that
 *  over guessing.
 *
 *  The ceiling has to clear a whole rate-limit window. The policy is 500
 *  requests per 60s, so Retry-After is as large as the window is wide - burn
 *  the quota at the START of a window and the API asks for 59s. A tighter cap
 *  looks reasonable and then quietly defeats the entire retry: measured
 *  against the live API, a 30s cap turned a rate-limited 100-user fetch into
 *  100 nulls without a single retry. Waiting is the lesser evil, because the
 *  alternative is silently wrong data - but the wait is announced
 *  (_trpcRateLimited), so a tool can say so rather than appear hung.
 *
 *  Note the browser can only read Retry-After if the Worker exposes it via
 *  Access-Control-Expose-Headers (it does). Against a proxy that doesn't,
 *  err.retryAfterMs is simply absent and a 429 falls back to a fixed wait -
 *  still far better than 400ms, which is guaranteed to be too early.
 */
const TRPC_TIMEOUT_MS             = 30_000;  // how long one request may take
const TRPC_RETRY_MAX_WAIT_MS      = 65_000;  // one full 60s window, plus slack
const TRPC_RATE_LIMIT_WAIT_MS     = 5_000;   // fallback when Retry-After is unreadable

function _retryDelayMs(err, attempt) {
  const advised = err?.retryAfterMs
    ?? (err?.status === 429 ? TRPC_RATE_LIMIT_WAIT_MS : null);
  const delay = advised ?? 400 * attempt;
  return delay > TRPC_RETRY_MAX_WAIT_MS ? null : delay;
}

/*
 *  Rate-limit waits go to the tool on screen, through the handler it sets;
 *  without one, to the console.
 */
let _onRateLimit = null;

/** @param {?function(number, number):void} fn Called with (waitMs, itemCount). */
function setRateLimitHandler(fn) { _onRateLimit = fn; }

/** @returns {?function} The handler currently installed, if any. */
function getRateLimitHandler() { return _onRateLimit; }

function _trpcRateLimited(waitMs, itemCount, label) {
  if (_onRateLimit) { _onRateLimit(waitMs, itemCount); return; }
  console.warn(`[trpc] rate limited on ${label}; waiting ${Math.round(waitMs / 1000)}s`);
}

function _retryAfterMs(headers, status) {
  const raw = headers?.get?.('retry-after');
  if (raw != null && raw !== '') {
    const secs = Number(raw);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const when = Date.parse(raw);
    if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  }
  // The game sends ratelimit-reset with every answer, so it is only advice
  // on a 429. A header that isn't there is no advice, not a wait of 0.
  const reset = status === 429 ? headers?.get?.('ratelimit-reset') : null;
  if (reset != null && reset !== '' && Number.isFinite(Number(reset))) return Math.max(0, Number(reset) * 1000);
  return null;
}

/* The dashboard and hosted tools share successful reads for this tab.
 * Only public market samples qualify for transaction caching. A player's
 * own history and the game's live clock always go back to the server. */
const MARKET_TTL_MS = 60_000;
function toolCacheTTL(endpoint, input) {
  switch (endpoint) {
    case 'gameConfig.getGameConfig': return 3_600_000;
    case 'gameConfig.getDates': return 0;
    case 'transaction.getPaginatedTransactions':
      return !input?.userId && input?.itemCode && ['trading', 'itemMarket'].includes(input.transactionType)
        ? MARKET_TTL_MS : 0;
    case 'managerOffer.getWageStats': return MARKET_TTL_MS;
    case 'wealthHistory': return 300_000;
  }
  switch (endpoint.split('.')[0]) {
    case 'country': case 'region': return 900_000;
    case 'user': case 'search': case 'inventory': case 'company': case 'work': return 120_000;
    case 'mu': case 'muLeague': return 300_000;
    case 'tradingOrder': case 'itemTrading': case 'gameStat': return MARKET_TTL_MS;
    default: return 90_000;
  }
}
let _trpcCacheOn = false;
let toolCacheGeneration = 0;
const _trpcInflight = new Map();
const _trpcResolved = new Map();

/*
 *  Cap on resolved entries, one per input: a few citizen sweeps can hold
 *  thousands. Nothing else evicts, since the TTL is checked on read, so an
 *  entry nobody asks for again stays until setTrpcCache(false).
 */
const TRPC_CACHE_MAX_ENTRIES = 5_000;

/** Distinguishes "not cached" from a cached null/undefined value. */
const TRPC_CACHE_MISS = Symbol('trpc cache miss');

/*
 *  One key scheme for both modes. A batch item is stored under the key it
 *  would have had as a scalar call, which is what lets the two share: a
 *  batched user.getUserLite fills the cache for a later single lookup of the
 *  same user, and vice versa.
 */
function _trpcKey(endpoint, input, batch = false) {
  return `${batch ? 'batch' : 'single'}|${endpoint}|${JSON.stringify(input ?? {})}`;
}

function _cacheSet(endpoint, input, value) {
  const ttl = toolCacheTTL(endpoint, input);
  if (!_trpcCacheOn || !ttl) return;
  const key = _trpcKey(endpoint, input);
  // Delete first so insertion order tracks most-recent write, making the
  // overflow eviction below drop genuinely old entries rather than
  // frequently-refreshed ones that merely got there early.
  _trpcResolved.delete(key);
  _trpcResolved.set(key, { value, expires: Date.now() + ttl });
  if (_trpcResolved.size <= TRPC_CACHE_MAX_ENTRIES) return;

  const now = Date.now();
  for (const [k, entry] of _trpcResolved) {
    if (now >= entry.expires) _trpcResolved.delete(k);
  }
  while (_trpcResolved.size > TRPC_CACHE_MAX_ENTRIES) {
    _trpcResolved.delete(_trpcResolved.keys().next().value);
  }
}

/**
 * Look up one input's cached value.
 *
 * @param {string} endpoint tRPC procedure name.
 * @param {Object} input The single input, in scalar form.
 * @param {boolean} [fresh=false] Skip the read (but keep the entry).
 * @returns {*|symbol} The cached value, or TRPC_CACHE_MISS.
 */
function _trpcCachedItem(endpoint, input, fresh = false) {
  if (fresh || !_trpcCacheOn) return TRPC_CACHE_MISS;
  const key = _trpcKey(endpoint, input);
  const entry = _trpcResolved.get(key);
  if (!entry) return TRPC_CACHE_MISS;
  if (Date.now() >= entry.expires) {
    _trpcResolved.delete(key);        // evict on read; nothing else sweeps
    return TRPC_CACHE_MISS;
  }
  return entry.value;
}

/*
 *  Store each fulfilled item of a batch under its own key. Rejections are
 *  never cached: a 404 is usually permanent, but a 404 that was really a
 *  blip would otherwise stick for the whole TTL, and the saving isn't worth
 *  serving a wrong absence.
 */
function _cacheBatchItems(endpoint, inputs, settled) {
  for (let i = 0; i < settled.length; i++) {
    if (settled[i].status === 'fulfilled') {
      _cacheSet(endpoint, inputs[i], settled[i].value);
    }
  }
}

// A refresh starts a new generation. Older reads can still finish for
// their callers, but cannot overwrite fresh values or remove newer requests.
function clearToolCache(groups = null) {
  toolCacheGeneration++;
  for (const cache of [_trpcResolved, _trpcInflight]) {
    if (!groups) { cache.clear(); continue; }
    for (const key of cache.keys()) {
      const endpoint = key.split('|', 2)[1];
      if (groups.includes(endpoint.split('.')[0])) cache.delete(key);
    }
  }
}

function setTrpcCache(on) {
  if (_trpcCacheOn && !on) clearToolCache();
  _trpcCacheOn = on;
}

// A pick can also change coworkers and company output. Keep unrelated
// prices, regions and profiles, and let the live checks refill these keys.
function invalidateTraining(companyId, userId) {
  toolCacheGeneration++;
  const affected = [
    ['employee.getCompanyEmployees', { companyId }],
    ['employee.getCompanyEstimate', { companyId }],
    ['employee.getManagerPointValue', { companyId }],
    ['company.getById', { companyId }],
    ['work.getStatsByCompany', { companyId }],
    ['work.getStatsByCompany', { companyId, days: 2 }],
    ['user.getUserById', { userId }],
  ];
  for (const [endpoint, input] of affected) {
    _trpcResolved.delete(_trpcKey(endpoint, input));
    _trpcInflight.delete(_trpcKey(endpoint, input));
  }
  for (const key of _trpcInflight.keys()) {
    if (affected.some(([endpoint, input]) => key.startsWith(`batch|${endpoint}|`) && key.includes(JSON.stringify(input)))) {
      _trpcInflight.delete(key);
    }
  }
}

function sharedRead(key, load, store) {
  if (_trpcInflight.has(key)) return _trpcInflight.get(key);
  const request = load().then(value => {
    if (_trpcInflight.get(key) === request) store(value);
    return value;
  }).finally(() => { if (_trpcInflight.get(key) === request) _trpcInflight.delete(key); });
  _trpcInflight.set(key, request);
  return request;
}

/** A player's daily wealth snapshots; null for a player who has none yet. Rejects when they couldn't be read. */
function wealthHistory(userId) {
  const hit = _trpcCachedItem('wealthHistory', userId);
  if (hit !== TRPC_CACHE_MISS) return Promise.resolve(hit);
  const key = _trpcKey('wealthHistory', userId);
  return sharedRead(key, async () => {
    const url = `data/wealth/${encodeURIComponent(userId)}.json?t=${Math.floor(Date.now() / 30000)}`;
    const res = await fetch(url, { cache: 'no-cache' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }, data => _cacheSet('wealthHistory', userId, data));
}

/**
 * Call a game API tRPC query through the shared proxy.
 *
 * Scalar mode (the default):
 *   trpc('user.getUserLite', { userId }, { retry: true })
 *
 * `inputOrInputs` must be one non-array, JSON-serialisable tRPC input. The
 * promise resolves to the unwrapped `result.data` value. Transport, HTTP, and
 * tRPC procedure errors reject the promise.
 *
 * Batch mode:
 *   trpc('user.getUserLite', [{ userId: a }, { userId: b }], { batch: true })
 *
 * `inputOrInputs` must be an array of inputs for the SAME endpoint. One HTTP
 * batch request is sent and the promise resolves to an array in the same order
 * using Promise.allSettled's shape:
 *   { status: 'fulfilled', value } | { status: 'rejected', reason }
 * An item-level error therefore does not reject the whole batch. Keep batches
 * modest because all encoded inputs are placed in the request URL.
 *
 * Exact concurrent calls share one in-flight promise. When setTrpcCache(true)
 * is active, successful results are resolved-cached PER INPUT, under the key
 * that input would have had as a scalar call - so a batch fills the cache for
 * later single lookups and for any overlapping list. Failed items are never cached.
 * `fresh: true` skips the resolved-cache read but still shares an identical
 * in-flight request and stores the new response.
 *
 * `retry: true` allows up to three attempts for transient failures. For batch
 * mode, a transient item error retries the complete batch; after the final
 * attempt, any remaining item errors are returned as rejected results.
 *
 * @param {string} endpoint tRPC procedure name, e.g. `user.getUserLite`.
 * @param {Object|Object[]|null} [inputOrInputs={}] One input, or an input array when batching.
 *   Pass null for a procedure that takes no input at all: those reject even {}.
 * @param {Object} [options]
 * @param {boolean} [options.batch=false] Send all array entries in one HTTP batch.
 * @param {boolean} [options.retry=false] Retry transient failures, up to three attempts.
 * @param {number|null} [options.timeoutMs=30000] Abort each HTTP attempt after this many milliseconds; null never does.
 * @param {boolean} [options.fresh=false] Bypass a resolved cached value for this call.
 * @returns {Promise<*>} Unwrapped data in scalar mode; settled results in batch mode.
 * @throws {TypeError} If `batch` is not boolean or the input shape does not match it.
 */
function trpc(endpoint, inputOrInputs = {}, {
  batch = false,
  retry = false,
  timeoutMs = TRPC_TIMEOUT_MS,
  fresh = false,
} = {}) {
  if (typeof batch !== 'boolean') throw new TypeError('tRPC batch option must be a boolean');
  if (batch && !Array.isArray(inputOrInputs)) {
    throw new TypeError('Batch tRPC input must be an array');
  }
  if (!batch && Array.isArray(inputOrInputs)) {
    throw new TypeError('Scalar tRPC input must not be an array');
  }
  if (batch && !inputOrInputs.length) return Promise.resolve([]);

  const key = _trpcKey(endpoint, inputOrInputs, batch);

  if (!batch) {
    const hit = _trpcCachedItem(endpoint, inputOrInputs, fresh);
    if (hit !== TRPC_CACHE_MISS) return Promise.resolve(hit);
  }
  return sharedRead(key,
    () => _trpcExec(endpoint, inputOrInputs, { batch, retry, timeoutMs }, 1),
    value => {
      if (batch) _cacheBatchItems(endpoint, inputOrInputs, value);
      else _cacheSet(endpoint, inputOrInputs, value);
    });
}

/*
 *  What players are told when War Era data can't be loaded: plain words, with
 *  no endpoints or status codes. Every tool shows err.message from trpc(), so
 *  this is the one place the wording lives. The technical text (procedure,
 *  status and the server's own reason) goes on err.detail and to the console
 *  for whoever is debugging; isTransientError() reads both.
 */
const DATA_MESSAGES = {
  rateLimited: (secs) => `${RATE_LIMIT_LEAD} ${secs
    ? `They refresh in about ${secs} seconds; try again then.` : 'They refresh within a minute; try again then.'}`,
  originNotAllowed: () => `This copy of the tools isn't allowed to load War Era data. Use the tools at https://we.hawtre.net instead.${
    location.hostname === 'we.hawtre.net' ? '' : ' (Previewing a copy? Add ?proxy=<your Worker URL> to the address.)'}`,
  serverError: () => "War Era's servers aren't answering properly right now. Try again in a minute.",
  refused: () => "War Era didn't provide some of the data this needs. Try again later, and let us know if it keeps happening.",
  unreadable: () => "War Era sent back something we couldn't read. Try again in a minute.",
  timedOut: () => 'War Era took too long to answer. Try again in a minute.',
  unreachable: () => "Couldn't reach our data service. Check your internet connection; if you use an ad or privacy blocker, allow this site.",
};

// How every rate-limit message opens: lendLink() knows one by it.
const RATE_LIMIT_LEAD = "We've used up our requests to War Era for the moment.";

/*
 *  For a message saying the requests ran out: a link to the page where
 *  players raise the limit, as HTML to put after the escaped message. Empty
 *  for any other message.
 */
function lendLink(message) {
  return String(message ?? '').includes(RATE_LIMIT_LEAD)
    ? ' <a class="lend-link" href="#lend-token">Lend a token to raise the limit</a>' : '';
}

function dataError(message, detail, props = {}) {
  console.warn(`[trpc] ${detail}`);
  return Object.assign(new Error(message), { detail }, props);
}

function _messageForStatus(status, retryAfterSecs = null) {
  if (status === 429) {
    return DATA_MESSAGES.rateLimited(Number.isFinite(retryAfterSecs) && retryAfterSecs > 0 ? Math.ceil(retryAfterSecs) : null);
  }
  return status >= 500 ? DATA_MESSAGES.serverError() : DATA_MESSAGES.refused();
}

/*
 *  The server's own reason from an error response, for err.detail: the proxy
 *  answers { error: 'text' } or { error: { message } }, and the game's tRPC
 *  errors carry { error: { message } } or { error: { json: { message } } }.
 */
function _apiErrorText(body) {
  const item = Array.isArray(body) ? body[0] : body;
  const e = item?.error;
  const text = typeof e === 'string' ? e : e?.message ?? e?.json?.message ?? e?.data?.message;
  return typeof text === 'string' && text.trim() ? text.trim().slice(0, 200) : null;
}

function _trpcResponseError(item, label) {
  if (!item?.error) return null;
  const msg = item.error.message || item.error.data?.message || 'unknown error';
  const status = item.error.data?.httpStatus ?? item.error.data?.status ?? item.error.status;
  return dataError(_messageForStatus(status), `${label} → ${String(msg).slice(0, 120)}`,
    Number.isInteger(status) ? { status } : {});
}

function _trpcResponseValue(item) {
  return Object.prototype.hasOwnProperty.call(item?.result ?? {}, 'data')
    ? item.result.data
    : item;
}

/**
 * Build the URL for one same-endpoint batch request.
 *
 * Procedure names are comma-separated and inputs are encoded as a numerically
 * indexed object, as required by the proxy's tRPC batch protocol. Everything
 * rides in the URL, which is why trpcMany() measures this to size its chunks.
 *
 * @param {string} endpoint tRPC procedure name.
 * @param {Object[]} inputs Batch inputs.
 * @returns {string} The absolute request URL.
 */
function _trpcBatchUrl(endpoint, inputs) {
  const endpoints = inputs.map(() => endpoint).join(',');
  const indexedInputs = Object.fromEntries(
    inputs.map((input, index) => [index, input ?? {}])
  );
  return `${API_BASE}/${endpoints}?batch=1&input=${encodeURIComponent(JSON.stringify(indexedInputs))}`;
}

/**
 * Execute one scalar or same-endpoint batch HTTP request.
 *
 * This is the wire-format and retry layer behind trpc(); callers should use
 * trpc() so validation, in-flight deduplication, and resolved caching apply.
 * Inputs have already been validated by trpc(); `attempt` is for its own retries.
 */
async function _trpcExec(endpoint, inputOrInputs, { batch, retry, timeoutMs }, attempt) {
  const MAX_ATTEMPTS = retry ? 3 : 1;
  const label = batch ? `${endpoint} batch` : endpoint;
  let url;
  if (batch) {
    url = _trpcBatchUrl(endpoint, inputOrInputs);
  } else if (inputOrInputs === null) {
    url = `${API_BASE}/${endpoint}`;
  } else {
    url = `${API_BASE}/${endpoint}?input=${encodeURIComponent(JSON.stringify(inputOrInputs))}`;
  }
  const ctrl = timeoutMs ? new AbortController() : null;
  const t = timeoutMs ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    let res;
    try {
      res = await fetch(url, ctrl ? { signal: ctrl.signal } : undefined);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      // No response at all: offline, DNS, CORS, a blocker, or the server is down.
      throw dataError(DATA_MESSAGES.unreachable(), `${label} → no response (${e.message})`, { network: true });
    }
    if (!res.ok) {
      // A 429 here means every key in the proxy's pool is rate-limited: the
      // proxy already retries a limited key on another.
      const body = await res.json().catch(() => null);
      const text = _apiErrorText(body);
      // The Worker only serves the site's own address (and local
      // development). Anywhere else a player needs the real site; a
      // developer previewing elsewhere needs ?proxy=.
      const message = res.status === 403 && text === 'origin not allowed'
        ? DATA_MESSAGES.originNotAllowed()
        : _messageForStatus(res.status, Number(res.headers.get('Retry-After')));
      const err = dataError(message, `${label} → HTTP ${res.status}${text ? `: ${text}` : ''}`, { status: res.status });
      const retryAfterMs = _retryAfterMs(res.headers, res.status);
      if (retryAfterMs != null) err.retryAfterMs = retryAfterMs;
      throw err;
    }
    const json = await res.json().catch(e => {
      if (e.name === 'AbortError') throw e;   // out of time partway through the answer
      throw dataError(DATA_MESSAGES.unreadable(), `${label} → response isn't JSON`);
    });
    if (batch) {
      if (!Array.isArray(json) || json.length !== inputOrInputs.length) {
        throw dataError(DATA_MESSAGES.unreadable(), `${label} → malformed response`);
      }
      const settled = json.map((item, index) => {
        const reason = _trpcResponseError(item, `${endpoint}[${index}]`);
        return reason
          ? { status: 'rejected', reason }
          : { status: 'fulfilled', value: _trpcResponseValue(item) };
      });
      const transient = settled.find(result =>
        result.status === 'rejected' && isTransientError(result.reason)
      );
      if (transient && attempt < MAX_ATTEMPTS) throw transient.reason;
      return settled;
    }

    const item = Array.isArray(json) ? json[0] : json;
    const responseError = _trpcResponseError(item, endpoint);
    if (responseError) throw responseError;
    return _trpcResponseValue(item);
  } catch (e) {
    if (e.name === 'AbortError') e = dataError(DATA_MESSAGES.timedOut(), `${label} → timed out after ${timeoutMs} ms`, { timeout: true });
    if (attempt < MAX_ATTEMPTS && isTransientError(e)) {
      const delay = _retryDelayMs(e, attempt);
      if (delay != null) {
        if (e.status === 429) {
          _trpcRateLimited(delay, batch ? inputOrInputs.length : 1, label);
        }
        await new Promise(r => setTimeout(r, delay));
        return _trpcExec(endpoint, inputOrInputs, { batch, retry, timeoutMs }, attempt + 1);
      }
    }
    throw e;
  } finally {
    if (t) clearTimeout(t);
  }
}

/*
 *  Chunk limits for trpcMany.
 *
 *  A batch carries everything in the URL, so URL SIZE is what actually
 *  constrains a batch and it's what we pack against. The Worker runtime
 *  rejects a request whose URL exceeds 16 KB with a bare 500 - measured
 *  against the live proxy, 15,726 chars still answers 200 and 16,058 already
 *  500. TRPC_MANY_URL_BUDGET keeps ~25% clear of that cliff.
 *
 *  TRPC_MANY_MAX_CHUNK is a backstop for small inputs, which the budget alone
 *  would pack by the hundreds: it bounds the response (50 transaction inputs
 *  already return ~1.1 MB) and how many inputs a failed batch takes down.
 *  TRPC_MANY_CONCURRENCY keeps a 600-citizen sweep from opening a socket for
 *  every chunk at once.
 */
const TRPC_MANY_URL_BUDGET  = 12_000;
const TRPC_MANY_MAX_CHUNK   = 100;
const TRPC_MANY_CONCURRENCY = 4;

/*
 *  Repair passes for a chunk that came back with retryable failures. Total
 *  attempts per input is 1 + this, matching the 3 of scalar retry.
 */
const TRPC_MANY_REPAIR_PASSES = 2;

/**
 * Fetch one endpoint for many inputs using tRPC HTTP batching.
 *
 * This is the bulk counterpart to trpc(): instead of one request per input,
 * inputs are packed into batches by URL size and the batches are issued
 * `concurrency` at a time. A list of 200 users costs 2 requests rather than
 * 200, which is the difference between a sweep that finishes and one that
 * trips the API rate limit.
 *
 * The result is flat, in the same order and of the same length as `inputs`,
 * using Promise.allSettled's shape:
 *   { status: 'fulfilled', value } | { status: 'rejected', reason }
 * Failure is per item: a chunk whose whole request fails yields rejected
 * results for just that chunk's inputs, and the other chunks still resolve.
 * With `retry` (the default), retryable failures are then re-sent as a batch
 * of just the failures - so one bad item in a chunk of 100 costs one small
 * repair request, not a re-pull of all 100. Rate-limited retries wait as
 * long as the server's Retry-After asks.
 * Callers therefore never need a try/catch around trpcMany itself.
 *
 * @param {string} endpoint tRPC procedure name, e.g. `user.getUserLite`.
 * @param {Object[]} inputs One input per desired result; `[]` resolves to `[]`.
 * @param {Object} [options]
 * @param {number} [options.maxChunk=100] Backstop cap on inputs per batch.
 * @param {number} [options.concurrency=4] Batches in flight at once.
 * @param {boolean} [options.retry=true] Re-send retryable failures as a repair batch.
 * @param {number|null} [options.timeoutMs=30000] Abort each HTTP attempt after this long.
 * @param {boolean} [options.fresh=false] Bypass cached values; still caches what it fetches.
 * @param {function(number, number):void} [options.onProgress] Called with (done, total) after each batch.
 * @returns {Promise<Array<{status: string, value?: *, reason?: *}>>} Settled results, input order.
 * @throws {TypeError} If `inputs` is not an array.
 */
async function trpcMany(endpoint, inputs, {
  maxChunk    = TRPC_MANY_MAX_CHUNK,
  concurrency = TRPC_MANY_CONCURRENCY,
  retry       = true,
  timeoutMs   = TRPC_TIMEOUT_MS,
  fresh       = false,
  onProgress  = null,
} = {}) {
  if (!Array.isArray(inputs)) throw new TypeError('trpcMany inputs must be an array');
  const total = inputs.length;
  if (!total) return [];

  const results = new Array(total);

  // Serve whatever is already cached, and only fetch the rest. The cache is
  // per item, so this hits on overlapping lists and on anything a scalar call
  // or an earlier, differently-chunked sweep already fetched.
  const pending = [];
  for (let i = 0; i < total; i++) {
    const cached = _trpcCachedItem(endpoint, inputs[i], fresh);
    if (cached === TRPC_CACHE_MISS) pending.push(i);
    else results[i] = { status: 'fulfilled', value: cached };
  }

  let done = total - pending.length;
  if (done) onProgress?.(done, total);
  if (!pending.length) return results;

  // Pack each chunk up to the URL budget, with maxChunk as a backstop. The
  // budget is measured against the URL actually built for the request, so the
  // guard can't drift from the wire format. A single input that blows the
  // budget on its own still goes out alone - splitting it further isn't
  // possible, and letting the server reject it beats dropping it silently.
  // Chunks carry original indices, since cache hits leave gaps in the list.
  const chunks = [];
  let current = [];
  for (const index of pending) {
    current.push(index);
    const overBudget = current.length > 1
      && _trpcBatchUrl(endpoint, current.map(i => inputs[i])).length > TRPC_MANY_URL_BUDGET;
    if (overBudget) {
      current.pop();
      chunks.push(current);
      current = [index];
    } else if (current.length >= maxChunk) {
      chunks.push(current);
      current = [];
    }
  }
  if (current.length) chunks.push(current);

  let next = 0;

  /*
   *  Issue one batch, flattening a whole-batch failure (transport, HTTP,
   *  malformed response) into a rejected result per input so callers of
   *  runBatch only ever deal with one shape.
   *
   *  retry is false here on purpose: the inner retry re-sends the WHOLE
   *  batch, which at 100 inputs means re-pulling every good result to repair
   *  one bad one. repairChunk below re-sends only what failed instead.
   */
  async function runBatch(batchInputs) {
    try {
      return await trpc(endpoint, batchInputs, { batch: true, retry: false, timeoutMs, fresh });
    } catch (e) {
      return batchInputs.map(() => ({ status: 'rejected', reason: e }));
    }
  }

  /*
   *  Run a chunk, then re-send just the retryable failures.
   *
   *  Whole-batch and item-level failures repair through the same path: a
   *  dead batch is simply the case where every input needs repairing. Each
   *  pass waits as long as the failure itself advises.
   *
   *  Permanent failures (404, 400) are never repaired; they'd fail
   *  identically and cost another request to learn nothing.
   */
  async function repairChunk(chunkInputs) {
    const settled = await runBatch(chunkInputs);
    if (!retry) return settled;

    for (let pass = 1; pass <= TRPC_MANY_REPAIR_PASSES; pass++) {
      const broken = [];
      for (let i = 0; i < settled.length; i++) {
        const result = settled[i];
        if (result.status === 'rejected' && isTransientError(result.reason)) broken.push(i);
      }
      if (!broken.length) break;

      const reason = settled[broken[0]].reason;
      const delay = _retryDelayMs(reason, pass);
      if (delay == null) break;   // advised wait too long to sit through
      if (reason?.status === 429) _trpcRateLimited(delay, broken.length, `${endpoint} (${broken.length} inputs)`);
      await new Promise(r => setTimeout(r, delay));

      const repaired = await runBatch(broken.map(i => chunkInputs[i]));
      broken.forEach((target, k) => { settled[target] = repaired[k]; });
    }
    return settled;
  }

  async function pump() {
    while (next < chunks.length) {
      const indices = chunks[next++];
      const settled = await repairChunk(indices.map(i => inputs[i]));
      indices.forEach((target, k) => { results[target] = settled[k]; });
      done += indices.length;
      onProgress?.(done, total);
    }
  }

  await Promise.all(Array.from(
    { length: Math.min(concurrency, chunks.length) }, pump
  ));
  return results;
}

/**
 * trpcMany, unwrapped: resolves to plain values with `fallback` in place of
 * any rejected entry. Use it for the common case where a failed item should
 * simply drop out of the results rather than be reported.
 *
 * @param {string} endpoint tRPC procedure name.
 * @param {Object[]} inputs One input per desired result.
 * @param {Object} [options] As trpcMany, plus:
 * @param {*} [options.fallback=null] Value to substitute for a rejected item.
 * @returns {Promise<Array<*>>} Values in input order, `fallback` where an item failed.
 */
async function trpcManyValues(endpoint, inputs, { fallback = null, ...options } = {}) {
  const settled = await trpcMany(endpoint, inputs, options);
  return settled.map(result => result.status === 'fulfilled' ? result.value : fallback);
}

/*
 *  The game's cursor for a place in one of its lists: the rows after
 *  (time, ID) in the list's order, newest first. The format is the game's own
 *  and undocumented, so a read that makes its own cursors must be able to do
 *  without them.
 */
const LOWEST_ID = '0'.repeat(24);
const _listCursorAt = ms => 'v2.' + btoa(JSON.stringify([{ t: 'date', v: new Date(ms).toISOString() }, { t: 'str', v: LOWEST_ID }]))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// A sliced read: slices at most in one round, rounds that may cut slices
// again, and rows a page (the game's most).
const LIST_SLICES = { perRound: 100, cutRounds: 12, limit: 100 };

/**
 * Read one of the game's lists that runs newest first by (createdAt, _id)
 * from many places at once, where following its cursors would take one page
 * after another.
 *
 * `edges` cut the list into time slices. Each slice starts at a cursor made
 * for its upper edge (the newest slice at the newest row) and follows the
 * game's cursors from there; every round asks for each open slice's next page
 * together. A slice keeps the rows at or after its lower edge and the slice
 * below starts strictly before it, so slices meet with no row missed, and
 * rows in one millisecond stay together in the upper slice.
 *
 * A slice whose page came back full is cut again below that page. Rows come
 * in bursts (hundreds of dismantles in a minute), so the pieces double in
 * length going down: the first as long as the page took, where the burst most
 * likely goes on, the last ones long, where it has most likely ended. A burst
 * that goes on is cut again the next round. Pieces stop at as many as the
 * rest would fill at the page's density, and at LIST_SLICES.perRound slices a
 * round. After LIST_SLICES.cutRounds rounds no slice is cut again, and the
 * open ones page on.
 *
 * Throws when a page fails, when one is not in the list's order below where
 * its slice stood, or when two slices don't meet: the first row a slice reads
 * past its lower edge must be the first row of the slice below.
 *
 * @param {Object} options
 * @param {function(Object[]):Promise<Object[]>} options.fetchPages Sends many
 *   pages' inputs at once; one { status, value | reason } per input, in order.
 * @param {Object} options.input The list's other inputs.
 * @param {number[]} options.edges Times in ms, newest first. The last is
 *   where the read ends, that time included.
 * @param {function(Object[]):*} options.keep Hears every round's rows, and is
 *   awaited. A row can come twice, and rows older than the last edge come too.
 * @param {function(string):void} [options.onProgress] Hears the time down to
 *   which every row is read.
 * @param {function():void} [options.onRound] Runs after each round.
 * @returns {Promise<string|null>} The newest row's createdAt.
 */
async function readInSlices({ fetchPages, input, edges, keep, onProgress = () => {}, onRound = () => {} }) {
  const wrong = what => Object.assign(new Error(`The game's list ${what}`), { outOfOrder: true });
  const outOfOrder = () => wrong('came back out of order');
  const start = [...new Set(edges)], low = start.at(-1);
  // `after`: the place the slice stands, [ms, ID]; its next rows sort strictly below it.
  let open = start.slice(0, -1).map((hi, k) => ({ cursor: k ? _listCursorAt(hi) : null, after: k ? [hi, LOWEST_ID] : null, until: start[k + 1], made: k > 0 }));
  // The first row below an edge, by the slice that starts there and by the
  // one above that read past it; null when there was none.
  const heads = new Map(), passed = [];
  let top = null;
  for (let round = 1; open.length; round++) {
    const got = await fetchPages(open.map(s => ({ ...input, limit: LIST_SLICES.limit, ...(s.cursor ? { cursor: s.cursor } : {}) })));
    if (!Array.isArray(got) || got.length !== open.length) throw outOfOrder();
    const next = [], seen = [];
    open.forEach((s, i) => {
      const r = got[i];
      if (r?.status !== 'fulfilled') throw r?.reason ?? new Error("A page of the game's list failed");
      const items = r.value?.items, cursor = r.value?.nextCursor;
      if (!Array.isArray(items) || (cursor != null && typeof cursor !== 'string')) throw outOfOrder();
      if (s.made) heads.set(s.after[0], items[0]?._id ?? null);
      let after = s.after, below = null;
      for (const x of items) {
        const ms = typeof x?.createdAt === 'string' ? Date.parse(x.createdAt) : NaN;
        if (typeof x?._id !== 'string' || !Number.isFinite(ms)) throw outOfOrder();
        if (after && !(ms < after[0] || (ms === after[0] && x._id < after[1]))) throw outOfOrder();
        after = [ms, x._id];
        if (ms < s.until) below ??= x._id;
        seen.push(x);
      }
      if (!s.cursor && round === 1) top = items[0]?.createdAt ?? null;
      const last = items.at(-1);
      const lastMs = after?.[0], untilMs = s.until;
      if (!cursor || !last || lastMs < untilMs) { passed.push([untilMs, below]); return; }
      // The page's length in time, and the pages the rest would take at its density.
      const span = Math.max(1, Date.parse(items[0].createdAt) - lastMs);
      const left = open.length - i, want = Math.ceil((lastMs - untilMs) / span * items.length / LIST_SLICES.limit);
      const room = round > LIST_SLICES.cutRounds ? 0 : Math.max(0, Math.min(want - 1, Math.floor((LIST_SLICES.perRound - next.length - left) / left)));
      // Edges from the page down: span, 2 x span, 4 x span ..., the last piece takes what is left.
      const cuts = [lastMs];
      for (let w = span; cuts.length <= room && cuts.at(-1) - w > untilMs; w *= 2) cuts.push(cuts.at(-1) - w);
      cuts.push(untilMs);
      next.push({ cursor, after, until: cuts[1] });
      for (let k = 1; k < cuts.length - 1; k++) next.push({ cursor: _listCursorAt(cuts[k]), after: [cuts[k], LOWEST_ID], until: cuts[k + 1], made: true });
    });
    if (passed.some(([edge, id]) => heads.has(edge) && heads.get(edge) !== id)) throw wrong('came back with a gap');
    await keep(seen);
    open = next;
    onRound();
    // Every row above the newest place an open slice stands has been read.
    onProgress(new Date(open.reduce((a, s) => s.after && s.after[0] > a ? s.after[0] : a, low)).toISOString());
  }
  return top;
}

/**
 * A player's lite profile by exact username, case ignored. The game's search
 * is fuzzy and ranks other entities too, so the top ten hits are checked for
 * an exact match; the top hit is never taken on trust.
 *
 * @param {string} username As typed.
 * @param {Object} [options]
 * @param {function(number, number, number):void} [options.onProgress] Called
 *   with (profiles loaded, profiles to load, search matches) as the top hits load.
 * @param {Object} [options.request] trpc/trpcMany options for both calls
 *   (timeoutMs, fresh).
 * @returns {Promise<{user: Object|null, matches: number, profiles: Object[], missing: number}>}
 *   user.getUserLite's profile (null when none that loaded has that name), how
 *   many players the search matched, the top hits' profiles that loaded, and
 *   how many didn't.
 */
async function lookupUsername(username, { onProgress = null, request = {} } = {}) {
  const needle = username.trim().toLowerCase();
  if (!needle) return { user: null, matches: 0, profiles: [], missing: 0 };
  const search = await trpc('search.searchAnything', { searchText: username }, { retry: true, ...request });
  const all = search?.userIds || [], ids = all.slice(0, 10);
  if (!ids.length) return { user: null, matches: 0, profiles: [], missing: 0 };
  onProgress?.(0, ids.length, all.length);
  const progress = onProgress && ((done, total) => onProgress(done, total, all.length));
  const profiles = (await trpcManyValues('user.getUserLite', ids.map(userId => ({ userId })), { ...request, onProgress: progress })).filter(Boolean);
  const user = profiles.find(u => typeof u.username === 'string' && u.username.toLowerCase() === needle) || null;
  return { user, matches: all.length, profiles, missing: ids.length - profiles.length };
}

/**
 * The player a tool is run for, by name: lookupUsername's `user` once the
 * alliance gate has let them in, with checkAlliance's result as `home`.
 * Throws what to tell the visitor when there is no such player or they are
 * turned away. `options` are lookupUsername's, and `noMatch` is
 * usernameLookupError's.
 */
async function findPlayer(username, { noMatch, ...options } = {}) {
  const found = await lookupUsername(username, options);
  if (!found.user) throw usernameLookupError(username, found, noMatch);
  return { user: found.user, home: await checkAlliance(found.user) };
}

/**
 * The error for a username lookup that found no exact match: no match at
 * all, matches whose profiles failed to load, or the near names found.
 * `noMatch` is the text for the first.
 */
function usernameLookupError(username, { matches, profiles, missing }, noMatch = `No user found matching "${username}".`) {
  if (!matches) return new Error(noMatch);
  if (missing) {
    return new Error(`Found possible matches for "${username}" but couldn't load ${profiles.length ? `${missing} of` : 'any of'} their profiles. ` +
      'The data server may be having issues — wait a few seconds and try again.');
  }
  const found = profiles.map(u => u.username).filter(Boolean);
  return new Error(`No exact match for "${username}". Search returned: ${found.slice(0, 5).join(', ')}${found.length > 5 ? '…' : ''}`);
}

// What is inside a step of the loading panel. `sub` is HTML.
const stepHtml = (title, sub = '') => `<div class="step-icon"></div>
  <div class="step-body"><div class="step-title">${escapeHtml(title)}</div><div class="step-sub">${sub}</div></div>
  <div class="step-count"></div>`;

/*
 *  A rate-limit wait can be most of a minute (the window is 60s wide), which
 *  is long enough that a silent pause reads as a hung tool. So the panel
 *  grows a step for it: injected when the wait starts, counting down, removed
 *  when it ends. It's transient rather than markup because it belongs to no
 *  particular pipeline - any step can be the one that gets rate limited.
 *
 *  The panel registers itself as the rate-limit handler while it's visible
 *  (reset() on, hide()/fadeOut() off), so the wait surfaces in whichever tool
 *  is actually running without any of its call sites passing a callback.
 *
 *  Its state is `waiting`, deliberately not `active`: markActiveAsError()
 *  targets the active step, and a rate-limit pause must not swallow the error
 *  marker for the real step underneath.
 */
function makeRateLimitStep(rootEl) {
  let row = null, timer = null, expiry = null, endsAt = 0;

  function clear() {
    if (timer) { clearInterval(timer); timer = null; }
    if (expiry) { clearTimeout(expiry); expiry = null; }
    if (row) { row.remove(); row = null; }
    endsAt = 0;
  }

  function tick() {
    const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
    if (left <= 0) { clear(); return; }
    row.querySelector('.step-count').textContent = `${left}s`;
  }

  function show(waitMs) {
    // Concurrent batches can each get rate limited; one row, latest deadline.
    endsAt = Math.max(endsAt, Date.now() + waitMs);
    if (!row) {
      row = document.createElement('div');
      row.className = 'step';
      row.dataset.state = 'waiting';
      row.dataset.step = 'ratelimit';
      row.innerHTML = stepHtml("We've used up our requests to War Era for the moment",
        `They refresh when the countdown ends, and loading carries on by itself.${lendLink(RATE_LIMIT_LEAD)}`);
      rootEl.appendChild(row);
    }
    tick();
    // The 1s interval only animates the countdown; removal is pinned to the
    // deadline itself, so the row can't outlive the wait by up to a tick.
    if (!timer) timer = setInterval(tick, 1000);
    if (expiry) clearTimeout(expiry);
    expiry = setTimeout(clear, Math.max(0, endsAt - Date.now()));
  }

  return { show, clear };
}

/*
 *  Stalled-step watch. A request with no timeout that never answers (a hung local Worker, say)
 *  would leave a step spinning in silence. While a step is active this
 *  shows how long it has waited; once one step waits STALL_MS, a notice in
 *  the panel says so and whether the API proxy answers its health check,
 *  rechecked every HEALTH_EVERY_MS, then what the player can do (`retryHint`). */
function makeStallWatch(rootEl, retryHint) {
  const STALL_MS = 15000, HEALTH_EVERY_MS = 30000;
  let timer = null, step = null, since = 0, checked = 0, epoch = 0;

  const elapsedOf = (el) => el.querySelector('.step-elapsed')
    || el.querySelector('.step-title').appendChild(Object.assign(document.createElement('span'), { className: 'step-elapsed' }));
  const notice = (text, isError) => {
    let el = rootEl.querySelector('.steps-stall');
    if (!text) { el?.remove(); return; }
    if (!el) el = rootEl.appendChild(Object.assign(document.createElement('div'), { className: 'steps-stall' }));
    el.textContent = text;
    el.classList.toggle('error', !!isError);
  };
  function clearMarks() {
    rootEl.querySelectorAll('.step-elapsed').forEach(e => e.remove());
    notice('');
  }
  async function tick() {
    const el = rootEl.querySelector('.step[data-state="active"]');
    if (el !== step) { clearMarks(); step = el; since = Date.now(); checked = 0; }
    if (!el) { stop(); return; }
    const waited = Date.now() - since;
    if (waited >= 3000) elapsedOf(el).textContent = ` · ${Math.floor(waited / 1000)} s`;
    if (waited < STALL_MS || Date.now() - checked < HEALTH_EVERY_MS) return;
    checked = Date.now();
    const mine = epoch;
    const what = el.querySelector('.step-title').firstChild?.textContent?.trim() || 'this step';
    notice(`Still waiting on "${what}" after ${Math.floor(waited / 1000)} s. Checking our data service…`);
    let up = false;
    try { up = (await fetch(`${WORKER_BASE}/healthz`, { signal: AbortSignal.timeout(5000) })).ok; } catch {}
    if (mine !== epoch || step !== el) return;
    const local = /^https?:\/\/(localhost|127\.0\.0\.1)/.test(WORKER_BASE);
    notice(up
      ? `Still waiting on "${what}". War Era is slow to answer right now. Keep waiting, or: ${retryHint}`
      : `Still waiting on "${what}". Our data service isn't responding right now. ${retryHint}${
          local ? ` (Local development: check that \`wrangler dev\` is running at ${WORKER_BASE}, and restart it if it has stuck.)` : ''}`, !up);
  }
  function start() {
    if (timer) return;
    timer = setInterval(tick, 1000);
    tick();   // time the step from when it starts, not from the first interval
  }
  function stop() {
    epoch += 1;
    if (timer) { clearInterval(timer); timer = null; }
    step = null;
    clearMarks();
  }
  return { start, stop };
}

/**
 * A tool's panel of loading steps, one for each of `titles`, numbered from 1.
 * `retryHint` ends the notice shown when a step takes too long.
 */
function makeSteps(rootEl, titles, { retryHint = 'Reload the page to try again.' } = {}) {
  rootEl.innerHTML = titles.map((title, i) => `<div class="step" data-state="pending" data-step="${i + 1}">${stepHtml(title)}</div>`).join('');
  const rateLimit = makeRateLimitStep(rootEl);
  const stall = makeStallWatch(rootEl, retryHint);
  let fading = [];   // fadeOut()'s timers

  function setStep(n, state, { sub, count } = {}) {
    const el = rootEl.querySelector(`.step[data-step="${n}"]`);
    if (!el) return;
    el.dataset.state = state;
    if (state === 'active') stall.start();
    if (sub   !== undefined) el.querySelector('.step-sub').textContent   = sub   ?? '';
    if (count !== undefined) el.querySelector('.step-count').textContent = count ?? '';
  }
  // setStep for one run, which does nothing once `live()` says another run
  // has taken the panel over.
  const setStepWhile = live => (...args) => { if (live()) setStep(...args); };
  function reset() {
    stall.stop();
    fading.forEach(clearTimeout);
    rootEl.classList.remove('hidden', 'fading');
    rateLimit.clear();
    // This panel owns rate-limit reporting for as long as it's on screen.
    setRateLimitHandler(rateLimit.show);
    for (const step of rootEl.querySelectorAll('.step')) {
      step.dataset.state = 'pending';
      step.querySelector('.step-sub').textContent = '';
      step.querySelector('.step-count').textContent = '';
    }
  }
  function markActiveAsError(message) {
    stall.stop();
    const active = rootEl.querySelector('.step[data-state="active"]');
    if (active) {
      active.dataset.state = 'error';
      active.querySelector('.step-sub').textContent = message;
    }
  }
  function fadeOut(delay = 1200) {
    release();
    fading = [
      setTimeout(() => rootEl.classList.add('fading'), delay),
      setTimeout(() => rootEl.classList.add('hidden'), delay + 500),
    ];
  }
  function hide() { release(); rootEl.classList.add('hidden'); }

  // Stop reporting into a panel the user can no longer see. Only give up the
  // global handler if it's still ours - another tool may have claimed it.
  function release() {
    stall.stop();
    rateLimit.clear();
    if (getRateLimitHandler() === rateLimit.show) setRateLimitHandler(null);
  }

  return { setStep, setStepWhile, reset, markActiveAsError, fadeOut, hide };
}

function makeStatus(el) {
  return function setStatus(text, isError = false) {
    if (!text) { el.classList.add('hidden'); return; }
    el.textContent = text;
    el.insertAdjacentHTML('beforeend', lendLink(text));
    el.classList.toggle('error', isError);
    el.classList.remove('hidden');
  };
}

/*
 *  The status line of a tool without a step panel, which tells rate-limit
 *  waits too: silent, one would read as a hang. `reportRateLimit` is the
 *  handler for setRateLimitHandler(). Its text goes when the wait ends (the
 *  longest one, when several run at once), unless another took its place.
 */
function makeStatusWithWaits(el) {
  const write = makeStatus(el);
  let timer = null, endsAt = 0;
  function setStatus(text, isError) {
    clearTimeout(timer);
    endsAt = 0;
    write(text, isError);
  }
  function reportRateLimit(waitMs, itemCount) {
    const until = Math.max(endsAt, Date.now() + waitMs), left = until - Date.now();
    setStatus(`Rate limited by the game API — retrying ${itemCount} request${itemCount === 1 ? '' : 's'} in ${Math.ceil(left / 1000)}s…`);
    endsAt = until;
    timer = setTimeout(() => setStatus(''), left);
  }
  return { setStatus, reportRateLimit };
}

// Keep every monthly boundary anchored to the same date, including month ends.
function wealthMonthBoundary(now, monthsAgo) {
  const date = new Date(now);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() - monthsAgo);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date;
}

function wealthMonthBucketIndex(iso, now) {
  const date = new Date(iso);
  let index = 0;
  // A reading on a boundary belongs to the interval starting there.
  while (date < wealthMonthBoundary(now, index + 1)) index++;
  return index;
}

function wealthMonthBucketKey(iso, now) {
  return wealthMonthBoundary(now, wealthMonthBucketIndex(iso, now)).toISOString().slice(0, 10);
}

// Weekly intervals are rolling 7-day windows counted back from now, like the
// monthly ones, rather than calendar weeks.
const WEALTH_WEEK_MS = 7 * 86400000;

function wealthWeekBoundary(now, weeksAgo) {
  return new Date(new Date(now).getTime() - weeksAgo * WEALTH_WEEK_MS);
}

function wealthWeekBucketIndex(iso, now) {
  // A reading on a boundary belongs to the interval starting there.
  return Math.max(0, Math.ceil((new Date(now) - new Date(iso)) / WEALTH_WEEK_MS) - 1);
}

function wealthWeekBucketKey(iso, now) {
  return wealthWeekBoundary(now, wealthWeekBucketIndex(iso, now)).toISOString().slice(0, 10);
}

// A reading's bucket: its day, or the week or month interval it falls in.
function wealthBucketKey(iso, bucket, now) {
  if (isNaN(new Date(iso))) return null;
  if (bucket === 'month') return wealthMonthBucketKey(iso, now);
  if (bucket === 'week')  return wealthWeekBucketKey(iso, now);
  return iso.slice(0, 10);
}

/** The latest reading of `key` in each bucket: a Map of bucket key to { t, v }. */
function wealthLatestByBucket(snaps, key, bucket, now) {
  const latest = new Map();
  for (const s of snaps) {
    const bk = wealthBucketKey(s.t, bucket, now);
    if (!bk || typeof s[key] !== 'number') continue;
    const prev = latest.get(bk);
    if (!prev || s.t > prev.t) latest.set(bk, { t: s.t, v: s[key] });
  }
  return latest;
}

// What wealth is made of, in display order: the game's stats.wealth fields.
const WEALTH_COMPONENTS = [
  { key: 'companies',  label: 'Companies', color: '#60a5fa' },
  { key: 'items',      label: 'Items',     color: '#fbbf24' },
  { key: 'money',      label: 'Money',     color: '#34d399' },
  { key: 'equipments', label: 'Equipment', color: '#a78bfa' },
  { key: 'weapons',    label: 'Weapons',   color: '#f87171' },
];

// Range choices, in display order. A bucket as wide as its range or wider
// would hold every reading, so only narrower buckets are offered.
const WEALTH_RANGES = [
  { key: 'day',     label: '1D',  title: 'Latest daily snapshot to now', buckets: ['day'] },
  { key: 'week',    label: '1W',  title: 'Last week',     buckets: ['day'] },
  { key: 'month',   label: '1M',  title: 'Last month',    buckets: ['day', 'week'] },
  { key: '3months', label: '3M',  title: 'Last 3 months', buckets: ['day', 'week', 'month'] },
  { key: 'all',     label: 'All', title: 'All time',      buckets: ['day', 'week', 'month'] },
];

function wealthRange(key) {
  return WEALTH_RANGES.find(r => r.key === key) || WEALTH_RANGES[WEALTH_RANGES.length - 1];
}

// Keep the chosen bucket unless the range rules it out; then use the widest
// bucket the range still allows.
function wealthBucketFor(range, bucket) {
  const { buckets } = wealthRange(range);
  return buckets.includes(bucket) ? bucket : buckets[buckets.length - 1];
}

// The chosen range and bucket persist across visits, shared by the dashboard
// card and the Wealth page.
const WEALTH_VIEW_KEY = 'warera:wealth-chart-view';

function loadWealthView(defaultRange = 'day') {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(WEALTH_VIEW_KEY) || 'null'); } catch { /* storage off */ }
  const range = WEALTH_RANGES.some(r => r.key === saved?.range) ? saved.range : defaultRange;
  return { range, bucket: wealthBucketFor(range, saved?.bucket) };
}

function saveWealthView(range, bucket) {
  try { localStorage.setItem(WEALTH_VIEW_KEY, JSON.stringify({ range, bucket })); } catch { /* storage off */ }
}

// Filter before bucketing so an older reading cannot enter the selected range.
// The day range opens at the latest stored (non-live) snapshot, so it shows
// what was earned since the last daily log, however long ago that was.
function wealthSnapshotsInRange(snapshots, range, now = new Date()) {
  if (range === 'all') return snapshots;
  let start;
  if (range === 'day') {
    const stored = snapshots.filter(s => !s.live).map(s => s.t).sort();
    if (!stored.length) return snapshots;
    start = new Date(stored[stored.length - 1]);
  } else if (range === 'week') {
    start = wealthWeekBoundary(now, 1);
  } else {
    start = wealthMonthBoundary(now, range === '3months' ? 3 : 1);
  }
  return snapshots.filter(s => new Date(s.t) >= start);
}

/** The earliest of `snapshots` with a figure for `key`, or null. */
function wealthFirstReading(snapshots, key) {
  return snapshots.reduce((a, s) => typeof s[key] === 'number' && (!a || s.t < a.t) ? s : a, null);
}

/**
 * The range and bucket buttons of a wealth chart. `view` ({ range, bucket })
 * is changed in place by a press, saved, and `onChange` called. `ranges` and
 * `buckets` hold the buttons, each with its key in data-val.
 */
function wireWealthView(view, ranges, buckets, onChange) {
  function mark() {
    const allowed = wealthRange(view.range).buckets;
    for (const b of ranges.querySelectorAll('button')) b.classList.toggle('active', b.dataset.val === view.range);
    for (const b of buckets.querySelectorAll('button')) {
      b.disabled = !allowed.includes(b.dataset.val);
      b.classList.toggle('active', b.dataset.val === view.bucket);
    }
  }
  function choose(range, bucket) {
    view.range = range;
    view.bucket = wealthBucketFor(range, bucket);
    saveWealthView(range, view.bucket);
    mark();
    onChange();
  }
  ranges.addEventListener('click', e => { const b = e.target.closest('button'); if (b) choose(b.dataset.val, view.bucket); });
  buckets.addEventListener('click', e => { const b = e.target.closest('button'); if (b && !b.disabled) choose(view.range, b.dataset.val); });
  mark();
}
