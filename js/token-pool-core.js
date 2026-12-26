/*
 *  LEND A TOKEN: the rules behind the page (#lend-token)
 *
 *  What the page says about the pool, where the player's own row sits in the
 *  list, and the wording for each answer the Worker can give. No DOM, so it
 *  also runs in Node.
 *
 *  The pool is what the Worker's GET /pool answers:
 *    { tokens, requestsPerToken, roster: [{ username, premium, since }],
 *      busiest: { requests, minute } }
 *  Every number the page shows comes from it. A roster entry has no id, and
 *  no name unless the player asked to be named and the game names them, so
 *  the player's own entry is found by name, or by the day it was lent and
 *  its Premium mark. A token whose owner the game can't name is lent all
 *  the same, and shows like a lender who chose not to be named.
 */
const TokenPoolCore = (() => {
  // The Worker and the game decide what a token is. This only catches an
  // obvious slip before a request is spent on it.
  const TOKEN_SHAPE = /^wae_[A-Za-z0-9]{16,252}$/;
  const USER_ID = /^[a-f0-9]{24}$/;
  const TAIL = /^[A-Za-z0-9]{4}$/;
  const DAY = /^\d{4}-\d{2}-\d{2}$/;

  const { num: count, day: dayText } = typeof module !== 'undefined' && module.exports ? require('./figures.js') : Figures;

  /*
   *  Whether a token may be sent to the Worker at `base`: only to the tools'
   *  own (`prod`), or to one on this computer (localhost, 127.0.0.1 or [::1],
   *  any port) for local work. A link's ?proxy= can name any server, and
   *  reading the pool through it sends nothing secret, but a token must not
   *  go there. Judged by the Worker's address, never the page's.
   */
  const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
  function sendsTokensTo(base, prod) {
    let url;
    try { url = new URL(base); } catch { return false; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return LOOPBACK.has(url.hostname) || url.origin === new URL(prod).origin;
  }

  // The field's complaint about what was pasted, or null when it can be sent.
  function tokenProblem(raw) {
    const token = String(raw ?? '').trim();
    if (!token) return 'Paste your token first.';
    if (!token.startsWith('wae_')) return "That doesn't look like a War Era API token. They start with wae_.";
    if (!TOKEN_SHAPE.test(token)) return 'That token looks cut off, or has something extra around it. Copy it again from War Era.';
    return null;
  }

  /*
   *  All the browser remembers of a lent token: whose it is (when the game
   *  named the owner), its last four characters and the day it was lent (the
   *  roster shows that day to everyone), to mark the player's row on a later
   *  visit. Never the token. Without an owner the day is what finds the row,
   *  so it is needed.
   */
  function marker(userId, tail, since) {
    if (!TAIL.test(tail ?? '')) return null;
    const day = DAY.test(since ?? '') ? { since } : {};
    if (userId == null) return day.since ? { tail, ...day } : null;
    return USER_ID.test(userId) ? { userId, tail, ...day } : null;
  }
  function readMarker(text) {
    try {
      const saved = JSON.parse(text);
      return marker(saved?.userId, saved?.tail, saved?.since);
    } catch {
      return null;
    }
  }

  function headline(pool) {
    const players = pool.roster.length;
    if (!players) return 'No player lends these tools a token yet';
    return players === 1 ? '1 player keeps these tools fast' : `${count(players)} players keep these tools fast`;
  }

  /*
   *  The busiest minute of the UTC day against what the pool may send in a
   *  minute. The count can read a little low, so it is worded as "about".
   *  It can also pass the limit (refused requests are counted, and the pool
   *  may have been bigger earlier in the day): the bar stops at 100%.
   *  `percent` is null when there is no bar to draw: no limit known yet.
   *  `lentNow` is set just after the player's own token was added.
   */
  function load(pool, { lentNow = false } = {}) {
    const perToken = pool.requestsPerToken || null;
    const limit = perToken ? pool.tokens * perToken : null;
    const quiet = !pool.busiest?.minute;
    const requests = quiet ? 0 : pool.busiest.requests;
    // Rounded down, so the bar only reads full when the limit was reached.
    const percent = limit ? Math.min(100, Math.floor(requests / limit * 100)) : null;
    const value = quiet ? 'No requests yet'
      : limit ? `About ${count(requests)} of ${count(limit)} requests`
      : `About ${count(requests)} requests`;
    const notes = [];
    if (quiet && limit) notes.push(`The pool may send ${count(limit)} requests a minute.`);
    if (perToken) {
      notes.push(lentNow
        ? `Your token added room for ${count(perToken)} more requests a minute.`
        : `One more token adds room for ${count(perToken)} more requests a minute.`);
    }
    return {
      value, percent, limit,
      minute: quiet ? null : pool.busiest.minute,
      level: percent == null ? null : percent >= 100 ? 'full' : percent >= 70 ? 'high' : 'ok',
      note: notes.join(' '),
    };
  }

  // `day` is a UTC day (2026-11-20), as the roster gives it.
  function sinceText(day, now = new Date()) {
    if (day === now.toISOString().slice(0, 10)) return 'since today';
    const date = new Date(`${day}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) return '';
    const year = date.getUTCFullYear() === now.getUTCFullYear() ? {} : { year: 'numeric' };
    return `since ${dayText(date, { month: 'long', ...year, timeZone: 'UTC' })}`;
  }

  // Two letters and a colour for a named player's badge.
  function badge(username) {
    const letters = String(username).replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '?';
    let hash = 0;
    for (const ch of String(username)) hash = (hash * 31 + ch.codePointAt(0)) % 360;
    return { letters, hue: hash };
  }

  /*
   *  The index of the player's own roster entry, or -1. A named entry matches
   *  on the name. Unnamed entries lent on the same day with the same Premium
   *  mark look alike, so the first of those stands for the player (the mark
   *  is not compared while the player's is unknown); without the day an
   *  unnamed entry can't be told from another's.
   */
  function findMine(roster, mine) {
    const named = mine.username == null ? -1 : roster.findIndex(e => e.username != null && e.username === mine.username);
    if (named >= 0 || !mine.since) return named;
    return roster.findIndex(e => e.username == null && e.since === mine.since
      && (mine.premium == null || e.premium === Boolean(mine.premium)));
  }

  /*
   *  The pool with the player's own row placed in it.
   *
   *  `mine` is what is known of the player's token: { since } as remembered,
   *  { username, premium } once the player is known, and { listed, answered }
   *  when the Worker has answered for it this visit. Returns { pool, at,
   *  gone }:
   *
   *  - `at` is the index of the player's entry, shown as the lend answer
   *    said where `listed` is known. The pool's answer can be half a minute
   *    behind a lend, so an entry that is missing just after one (`answered`)
   *    is added here, with its token counted.
   *  - `at` is -1 when the entry can't be told apart: the roster is left
   *    alone. That is an unnamed player whose day is not known, or whose
   *    Premium mark has changed since the roster was last brought up to date.
   *  - `gone` when the roster can't hold the player's token any more: nobody
   *    of that name, and no unnamed entry it could be.
   */
  function seat(pool, mine) {
    const roster = pool.roster.slice();
    const at = findMine(roster, mine);
    if (at >= 0) {
      if (mine.listed != null) roster[at] = { ...roster[at], username: mine.listed ? mine.username : null };
      return { pool: { ...pool, roster }, at, gone: false };
    }
    if (mine.since && mine.answered) {
      const entry = { username: mine.listed ? mine.username : null, premium: Boolean(mine.premium), since: mine.since };
      const later = roster.findIndex(e => e.since > mine.since);
      const index = later < 0 ? roster.length : later;
      roster.splice(index, 0, entry);
      return { pool: { ...pool, roster, tokens: pool.tokens + 1 }, at: index, gone: false };
    }
    // With a name to look for, only an unnamed entry can be the player's, lent
    // on the remembered day if there is one. Without one (not looked up, or a
    // token the game named nobody for, who may have been named since), any
    // entry lent on that day may be, or any entry at all without the day.
    const possible = mine.username != null
      ? roster.some(e => e.username == null && (!mine.since || e.since === mine.since))
      : mine.since ? roster.some(e => e.since === mine.since) : roster.length > 0;
    return { pool, at: -1, gone: !possible };
  }

  /*
   *  What to tell the player for each refusal: the Worker's error codes, plus
   *  `unreachable` (no answer at all) and `origin` (a copy of the site the
   *  Worker does not serve). `field` marks the ones about the pasted text
   *  itself, shown at the field; `settings` adds a link to the game's
   *  settings page.
   */
  function problem(code, { retryAfter = null } = {}) {
    switch (code) {
      case 'bad_format':
        return { tone: 'bad', field: true, text: "That doesn't look like a War Era API token. They start with wae_." };
      case 'rejected':
        return { tone: 'bad', settings: true, title: "War Era doesn't recognise this token",
          text: 'It may have been revoked or regenerated since you copied it. In War Era, open Settings, then API Tokens, create a new one and paste it here.' };
      case 'too_many':
        return { tone: 'warn', title: 'Too many tries',
          text: `Wait ${retryAfter > 0 ? `about ${Math.ceil(retryAfter)} seconds` : 'a minute'} and try again.` };
      case 'game_unavailable':
        return { tone: 'warn', title: "War Era didn't answer the check", text: 'Nothing was saved. Try again in a minute.' };
      case 'not_configured':
        return { tone: 'warn', title: "Lending isn't set up here", text: "This copy of the tools has no token pool, so there is nowhere to keep a token." };
      case 'origin':
      case 'site_only':
        return { tone: 'bad', title: "This copy of the tools can't lend tokens", text: 'Use the tools at https://we.hawtre.net instead.' };
      case 'unreachable':
        return { tone: 'bad', title: "Couldn't reach our data service",
          text: 'Nothing was saved. Check your internet connection; if you use an ad or privacy blocker, allow this site.' };
      default:
        return { tone: 'warn', title: "That didn't work", text: 'Nothing changed on our side. Try again in a minute.' };
    }
  }

  return { sendsTokensTo, tokenProblem, marker, readMarker, headline, load, sinceText, badge, findMine, seat, problem };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = TokenPoolCore;
