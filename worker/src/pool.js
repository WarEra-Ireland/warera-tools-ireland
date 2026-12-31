/*
 *  Tokens lent by players
 *
 *  A player pastes their game API token on the site and it joins the key
 *  pool. Nothing is stored until the game has accepted the token. Whose it
 *  is doesn't matter to which requests it serves, but the game limits each
 *  account, not each token: a second token from one player adds nothing.
 *  So where the game names the owner the row is tied to them: a player holds
 *  one row, and a new token of theirs takes the old one's place. A token
 *  whose owner the game can't name is stored without one, as a row of its
 *  own, until the daily check names it.
 *
 *    POST /pool/tokens         { token, listed? }
 *    GET  /pool                who lends and how busy the pool is; answered
 *                              by the router, from roster() here
 *
 *  The token is stored encrypted under the POOL_TOKEN_KEY secret. Its
 *  SHA-256 is the row's key, finds a row from a pasted token without
 *  decrypting anything, and is the associated data of the encryption, so a
 *  ciphertext copied onto another row does not open. No response ever
 *  carries a token, only its last four characters.
 *
 *  Nothing here takes a token back: a player revokes or regenerates it in
 *  the game, and the pool drops it once the game stops accepting it.
 *
 *  The proxy reads the stored tokens into its key pool with lentTokens(), and
 *  takes out one the game has stopped accepting with forgetToken(). Once a
 *  day refreshLent() puts every stored token to the game and reads its
 *  owner's name and Premium again.
 */

import { GAME_API, UPSTREAM_UA } from './upstream.js';

// Checked loosely on purpose: the game decides what a valid token is, and
// this only keeps obvious non-tokens from being sent to it.
const TOKEN_SHAPE = /^wae_[A-Za-z0-9]{16,252}$/;
const USER_ID = /^[a-f0-9]{24}$/;
const MAX_BODY_BYTES = 2048;

/*
 *  Each check spends requests against the game, so tries are capped per
 *  address. The count lives in isolate memory: it slows one client down, it
 *  is not a guarantee across isolates.
 */
const TRIES_PER_WINDOW = 6;
const TRY_WINDOW_MS = 60_000;
const tries = new Map(); // address -> { count, resetAt }

const PROBLEMS = {
  rejected: [422, 'War Era does not recognise this token. It may have been revoked or regenerated.'],
  game_unavailable: [502, 'War Era did not answer the check. Try again in a minute.'],
};

const reply = (status, body, headers) => ({ status, body, headers });
export const fail = (status, code, message, extra = {}, headers) =>
  reply(status, { error: { code, message, ...extra } }, headers);
const problem = code => fail(PROBLEMS[code][0], code, PROBLEMS[code][1]);

// Seconds the caller has to wait, or 0 when this try is allowed.
function waitFor(request) {
  const address = request.headers.get('CF-Connecting-IP') || 'local';
  const now = Date.now();
  if (tries.size > 5000) {
    for (const [key, entry] of tries) if (entry.resetAt <= now) tries.delete(key);
  }
  let entry = tries.get(address);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + TRY_WINDOW_MS };
    tries.set(address, entry);
  }
  entry.count += 1;
  return entry.count > TRIES_PER_WINDOW ? Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) : 0;
}

// --- Sealing ---

const bytes = text => new TextEncoder().encode(text);
const toBase64 = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer)));
const fromBase64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

let imported = null; // { secret, key }: the secret is imported once per isolate

// null when the secret is missing or is not 32 bytes of base64.
async function sealingKey(env) {
  const secret = env.POOL_TOKEN_KEY;
  if (!secret) return null;
  if (imported?.secret === secret) return imported.key;
  let raw;
  try { raw = fromBase64(secret); } catch { return null; }
  if (raw.length !== 32) return null;
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  imported = { secret, key };
  return key;
}

// `hash` is the token's tokenHash(), the key of the row it is stored in.
export async function sealToken(env, token, hash) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: bytes(hash) }, await sealingKey(env), bytes(token));
  const out = new Uint8Array(iv.length + sealed.byteLength);
  out.set(iv);
  out.set(new Uint8Array(sealed), iv.length);
  return toBase64(out);
}

// Throws when the ciphertext was not sealed for this row under this key.
export async function openToken(env, sealed, hash) {
  const raw = fromBase64(sealed);
  const opened = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: bytes(hash) }, await sealingKey(env), raw.subarray(12));
  return new TextDecoder().decode(opened);
}

async function tokenHash(token) {
  const digest = await crypto.subtle.digest('SHA-256', bytes(token));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

// --- Asking the game ---

function askGame(path, token) {
  return fetch(`${GAME_API}/${path}`, { headers: { 'x-api-key': token, 'User-Agent': UPSTREAM_UA } });
}

/*
 *  Does the token work, and whose is it? Both in one request: the employee
 *  list needs a token, so the game answers it only for one that works (a
 *  dead one gets 401), and it answers for the token's owner, every employee
 *  naming that owner. The game refuses tokens on its "who am I" call and on
 *  nearly every other call about the token's own account, so this is the
 *  only way to a name. An account with no employees has a working token and
 *  no owner to name: { userId: null }.
 *
 *  The list runs to hundreds of kilobytes, so it is scanned for owner ids
 *  rather than parsed. Only if they disagree (some nested record naming
 *  another player) is it parsed, to read the employees' own owner; if those
 *  disagree too, nobody is named.
 */
async function tokenOwner(token) {
  let res;
  try { res = await askGame('employee.getMyEmployees', token); } catch { return { problem: 'game_unavailable' }; }
  if (res.status === 401 || !res.ok) {
    res.body?.cancel();
    return { problem: res.status === 401 ? 'rejected' : 'game_unavailable' };
  }

  let text;
  try { text = await res.text(); } catch { return { problem: 'game_unavailable' }; }
  const named = new Set(Array.from(text.matchAll(/"owner":"([a-f0-9]{24})"/g), m => m[1]));
  if (named.size === 1) return { userId: [...named][0] };

  let employees;
  try { employees = JSON.parse(text)?.result?.data; } catch { /* not the answer we know */ }
  if (!Array.isArray(employees)) return { problem: 'game_unavailable' };
  const owners = new Set(employees.map(e => e?.owner));
  const [only] = owners;
  return { userId: owners.size === 1 && USER_ID.test(only ?? '') ? only : null };
}

// What is kept of the game's record of a player, or null if it is not one.
function asPlayer(userId, user) {
  if (typeof user?.username !== 'string' || !user.username) return null;
  return { userId, username: user.username, premium: Boolean(user.infos?.isPremium) };
}

// The owner's current name and whether their account has Premium.
async function playerOf(userId, token) {
  try {
    const res = await askGame(`user.getUserLite?input=${encodeURIComponent(JSON.stringify({ userId }))}`, token);
    if (!res.ok) return null;
    return asPlayer(userId, (await res.json())?.result?.data);
  } catch {
    return null;
  }
}

/*
 *  The same for several players in one request, as a Map from user id. A
 *  player the game did not answer for is not in it, and neither is anyone if
 *  the request failed.
 */
async function playersNow(userIds, token) {
  const procs = userIds.map(() => 'user.getUserLite').join(',');
  const input = Object.fromEntries(userIds.map((userId, i) => [i, { userId }]));
  const found = new Map();
  try {
    const res = await askGame(`${procs}?batch=1&input=${encodeURIComponent(JSON.stringify(input))}`, token);
    if (!res.ok) {
      res.body?.cancel();
      return found;
    }
    const items = await res.json();
    if (!Array.isArray(items)) return found;
    userIds.forEach((userId, i) => {
      const player = asPlayer(userId, items[i]?.result?.data);
      if (player) found.set(userId, player);
    });
  } catch { /* nobody found */ }
  return found;
}

// --- The proxy's side ---

/*
 *  Every stored token, opened, with its owner's Premium flag as stored (off
 *  where the owner is unknown). A row that does not open (sealed under
 *  another key, or copied from another row) is skipped. Without the database or the key there are none; a database
 *  that fails throws.
 */
export async function lentTokens(env) {
  if (!env.DB || !(await sealingKey(env))) return [];
  const { results } = await env.DB.prepare('SELECT token_hash, token_enc, premium FROM pool_tokens').all();
  const opened = [];
  for (const row of results) {
    try {
      opened.push({ token: await openToken(env, row.token_enc, row.token_hash), premium: Boolean(row.premium) });
    } catch { /* not ours to open */ }
  }
  return opened;
}

/*
 *  Does the game still accept this token? true or false when it says so, null
 *  when it could not be asked. The game only checks a token on procedures
 *  that need one, so this asks the smallest of them: the owner's workforce
 *  summary, a few hundred bytes, which a token that works always gets.
 */
export async function gameAccepts(token) {
  try {
    const res = await askGame('employee.getMyWorkforceSummary', token);
    res.body?.cancel();
    if (res.status === 401) return false;
    return res.ok ? true : null;
  } catch {
    return null;
  }
}

const FORGET = 'DELETE FROM pool_tokens WHERE token_hash = ?';

export async function forgetToken(env, token) {
  await env.DB.prepare(FORGET).bind(await tokenHash(token)).run();
}

/*
 *  The daily round
 *
 *  A revoked token is otherwise only found when a request that needs a token
 *  happens to pick it, and a row's name and Premium are as of the day it was
 *  lent. So once a day each stored token is put to the game: one it refuses
 *  is deleted, one it accepts has its `checked_at` moved, and one the game
 *  could not be asked about is left exactly as it is. The owners' names and
 *  Premium are then read again, several players to a request. A player the
 *  game no longer finds keeps their row and their old name.
 *
 *  A token stored without an owner is checked on the employee list instead
 *  of the workforce summary: one request either way, and if the account has
 *  hired since, the list names the owner, who is then read with the others.
 *  The game limits each account, not each token, so the pool keeps one token
 *  per player: if that player already holds a row, this one is deleted. If
 *  several ownerless rows turn out to be the same player in one run, the one
 *  lent first is kept and takes the owner (once the game finds their name),
 *  and the others are deleted.
 *
 *  Everything is written in one transaction at the end, so a run that fails
 *  on the way changes nothing, and neither does one that finds the game
 *  down. A row is only written while it still holds the token that was
 *  checked (a player who lent a new one in the meantime has fresher values)
 *  and the owner the run read (a run that overlaps this one may have named
 *  it). A token the game refused is deleted whatever its row says now.
 *
 *  A run may only send so many requests (50 on Cloudflare's free plan), so it
 *  takes the tokens checked longest ago first and stops at CHECKS_PER_RUN.
 *  With more tokens stored than that, a full round takes more than one run.
 *  Rows that do not open are passed over: there is no token to ask about.
 *
 *  `own` is the secret's keys, used for the names when no lent token was
 *  accepted. `sent` is called before each request, for the load meter. Needs
 *  the database and the key; throws when the database fails.
 */
const CHECKS_PER_RUN = 40;
// A request for names grows by about 80 characters of URL per player.
const NAMES_PER_REQUEST = 20;

// Does the game still accept this ownerless token, and does it name an owner now?
async function ownerNow(token) {
  const owner = await tokenOwner(token);
  if (owner.problem) return { accepted: owner.problem === 'rejected' ? false : null, found: null };
  return { accepted: true, found: owner.userId };
}

export async function refreshLent(env, own, sent) {
  const db = env.DB;
  const { results } = await db.prepare(
    `SELECT token_hash, user_id, username, premium, token_enc, added_at, checked_at FROM pool_tokens
     ORDER BY checked_at, token_hash`).all();

  const writes = [];
  const kept = []; // the rows whose token is still in the pool after its check
  const gone = new Set(); // the rows deleted as refused
  let asked = 0;
  for (const row of results) {
    if (asked === CHECKS_PER_RUN) break;
    let token;
    try { token = await openToken(env, row.token_enc, row.token_hash); } catch { continue; }
    asked += 1;
    sent();
    let accepted, found = null;
    if (row.user_id) accepted = await gameAccepts(token);
    else ({ accepted, found } = await ownerNow(token));
    if (accepted === false) {
      writes.push(db.prepare(FORGET).bind(row.token_hash));
      gone.add(row.token_hash);
      continue;
    }
    kept.push({ ...row, token, accepted, userId: row.user_id, found });
  }

  /*
   *  One row per player. A player who holds a row that is still there keeps
   *  it; otherwise the first lent of the rows that found them is kept and
   *  takes them. Every other row that found them is an extra.
   */
  const holders = new Set(results.filter(row => row.user_id && !gone.has(row.token_hash)).map(row => row.user_id));
  const finders = new Map(); // user id -> the ownerless rows that found them
  for (const row of kept) {
    if (row.found) finders.set(row.found, [...(finders.get(row.found) ?? []), row]);
  }
  const extras = [];
  for (const [userId, rows] of finders) {
    rows.sort((a, b) => a.added_at.localeCompare(b.added_at) || a.token_hash.localeCompare(b.token_hash));
    const keeper = holders.has(userId) ? null : rows.shift();
    if (keeper) keeper.userId = userId;
    for (const row of rows) extras.push({ row, userId, keeper: keeper?.token_hash ?? null });
  }
  const extra = new Set(extras.map(({ row }) => row));

  // Any key gets the names; one the game has just accepted is known to work.
  const key = kept.find(row => row.accepted)?.token ?? own[0] ?? kept[0]?.token;
  const named = kept.filter(row => row.userId && !extra.has(row));
  const players = new Map();
  for (let i = 0; i < named.length; i += NAMES_PER_REQUEST) {
    sent();
    const found = await playersNow(named.slice(i, i + NAMES_PER_REQUEST).map(row => row.userId), key);
    for (const [userId, player] of found) players.set(userId, player);
  }

  const now = new Date().toISOString();
  for (const row of kept) {
    if (extra.has(row)) continue;
    const player = players.get(row.userId);
    const checkedAt = row.accepted ? now : row.checked_at;
    if (!row.user_id && row.userId) {
      // Newly named, while nobody else holds that owner, even a row lent during the run.
      if (player) {
        writes.push(db.prepare(
          `UPDATE pool_tokens SET user_id = ?, username = ?, premium = ?, checked_at = ?
           WHERE token_hash = ? AND user_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM pool_tokens WHERE user_id = ?)`,
        ).bind(row.userId, player.username, Number(player.premium), checkedAt, row.token_hash, row.userId));
      } else {
        writes.push(db.prepare('UPDATE pool_tokens SET checked_at = ? WHERE token_hash = ? AND user_id IS NULL')
          .bind(checkedAt, row.token_hash));
      }
      // A row for that player lent during the run is the one kept.
      extras.push({ row, userId: row.userId, keeper: null });
      continue;
    }
    const username = row.user_id ? player?.username ?? row.username : row.username;
    const premium = row.user_id && player ? Number(player.premium) : row.premium;
    if (username === row.username && premium === row.premium && checkedAt === row.checked_at) continue;
    // Only while the row has the owner the run read (`IS` also matches no
    // owner): a run that overlaps this one may have named it meanwhile.
    writes.push(db.prepare(
      'UPDATE pool_tokens SET username = ?, premium = ?, checked_at = ? WHERE token_hash = ? AND user_id IS ?',
    ).bind(username, premium, checkedAt, row.token_hash, row.user_id));
  }

  /*
   *  An extra is deleted only while it is still unnamed and the row kept for
   *  its player is still there (by owner, or the kept row by its key, which
   *  may not have been named), as the write finds them, not as the run did.
   */
  for (const { row, userId, keeper } of extras) {
    writes.push(db.prepare(
      `DELETE FROM pool_tokens WHERE token_hash = ? AND user_id IS NULL
         AND EXISTS (SELECT 1 FROM pool_tokens WHERE user_id = ? OR token_hash = ?)`,
    ).bind(row.token_hash, userId, keeper));
  }
  if (writes.length) await db.batch(writes);
}

/*
 *  Who lends a token: one entry per row, longest-lending first, named only
 *  where the player asked to be and the game names them. An entry carries
 *  nothing else that could tell lenders apart: no id, nothing of the token,
 *  and the day it was lent rather than the moment. A lender the game can't
 *  name looks like one who chose not to be named.
 *
 *  `tokens` is the size of the whole pool: the lent ones plus those of `own`
 *  (the secret's keys) that nobody lent as well. Throws when the database
 *  fails.
 */
export async function roster(env, own) {
  const { results } = await env.DB.prepare(
    'SELECT username, premium, listed, added_at, token_hash FROM pool_tokens ORDER BY added_at, token_hash').all();
  const lent = new Set(results.map(row => row.token_hash));
  const ownHashes = await Promise.all(own.map(tokenHash));
  return {
    tokens: results.length + ownHashes.filter(hash => !lent.has(hash)).length,
    roster: results.map(row => ({
      username: row.listed && row.username ? row.username : null,
      premium: Boolean(row.premium),
      since: row.added_at.slice(0, 10),
    })),
  };
}

// --- Routes ---

// The refusal for a Worker without the database or a usable key, else null.
export async function notSetUp(env) {
  return env.DB && await sealingKey(env) ? null : fail(503, 'not_configured', 'The token pool is not set up.');
}

const ROW = 'token_hash, user_id, username, premium, listed, added_at, token_tail';

const playerOfRow = row => row.user_id
  ? { userId: row.user_id, username: row.username, premium: Boolean(row.premium) }
  : null;

/*
 *  Lending: the token must work; its owner is optional. The answer's
 *  `player` is null for a token whose owner the game can't name.
 *
 *  A named player's new token takes the place of the one they lent before
 *  (`replaced`): holding a token the game says is theirs is the same proof
 *  as holding the old one, and a second token from one account would add
 *  nothing. The choice to be named sent with it applies.
 *
 *  Game requests: one for an unnamed token, two for a named one.
 */
async function lend(env, body) {
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (!TOKEN_SHAPE.test(token)) {
    return fail(400, 'bad_format', 'That is not a War Era API token. They start with wae_.');
  }
  const db = env.DB;
  const hash = await tokenHash(token);
  const asked = typeof body.listed === 'boolean' ? body.listed : null;

  // The same token again: nothing to check, but the player may be changing
  // whether they are named.
  const same = await db.prepare(`SELECT ${ROW} FROM pool_tokens WHERE token_hash = ?`).bind(hash).first();
  if (same) {
    const listed = asked ?? Boolean(same.listed);
    if (listed !== Boolean(same.listed)) {
      await db.prepare('UPDATE pool_tokens SET listed = ? WHERE token_hash = ?').bind(listed ? 1 : 0, hash).run();
    }
    return reply(200, {
      status: 'unchanged',
      player: playerOfRow(same),
      token: { tail: same.token_tail, addedAt: same.added_at },
      listed,
    });
  }

  const owner = await tokenOwner(token);
  if (owner.problem) return problem(owner.problem);
  let player = null, held = null;
  if (owner.userId) {
    player = await playerOf(owner.userId, token);
    if (!player) return problem('game_unavailable');
    held = await db.prepare(`SELECT ${ROW} FROM pool_tokens WHERE user_id = ?`).bind(player.userId).first();
  }

  const now = new Date().toISOString();
  const listed = asked ?? Boolean(held?.listed);
  const tail = token.slice(-4);
  // A named player's row takes the new token in place; an ownerless token
  // never meets that conflict and is a row of its own.
  await db.prepare(
    `INSERT INTO pool_tokens (token_hash, user_id, username, token_enc, token_tail, premium, listed, added_at, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       token_hash = excluded.token_hash, username = excluded.username, token_enc = excluded.token_enc,
       token_tail = excluded.token_tail, premium = excluded.premium, listed = excluded.listed,
       checked_at = excluded.checked_at`,
  ).bind(hash, player?.userId ?? null, player?.username ?? null, await sealToken(env, token, hash), tail,
    player?.premium ? 1 : 0, listed ? 1 : 0, now, now).run();

  return reply(200, {
    status: held ? 'replaced' : 'added',
    player,
    token: { tail, addedAt: held?.added_at ?? now },
    listed,
  });
}

/*
 *  The request's body as text, or null once it is longer than `max` bytes. A
 *  declared Content-Length over the cap is refused unread; otherwise the
 *  stream is read only until it passes the cap, then cancelled.
 */
async function bodyWithin(request, max) {
  const declared = Number(request.headers.get('Content-Length'));
  if (declared > max) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const whole = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.byteLength;
  }
  return new TextDecoder().decode(whole);
}

/*
 *  `fromSite` is true for a request carrying one of the site's origins. The
 *  proxy answers scripts that send no Origin; this route doesn't, since only
 *  the page has a reason to call it. A script can forge the header, so
 *  this is a speed bump beside the per-address cap, not a lock.
 */
export async function handlePool(request, env, url, fromSite) {
  if (url.pathname !== '/pool/tokens') return fail(404, 'no_route', 'not found');
  if (request.method !== 'POST') return fail(405, 'bad_request', 'POST required');
  if (!fromSite) return fail(403, 'site_only', 'Tokens are lent on the site.');
  const missing = await notSetUp(env);
  if (missing) return missing;

  const wait = waitFor(request);
  if (wait) {
    return fail(429, 'too_many', 'Too many tries. Wait a minute and try again.', {}, { 'Retry-After': String(wait) });
  }

  let text = '';
  try { text = await bodyWithin(request, MAX_BODY_BYTES); } catch { /* handled below */ }
  if (text === null) return fail(413, 'bad_request', 'Send JSON with a token, and nothing more.');
  let body = null;
  try { body = JSON.parse(text); } catch { /* handled below */ }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail(400, 'bad_request', 'Send JSON with a token.');
  }

  try {
    return await lend(env, body);
  } catch {
    return fail(503, 'store_unavailable', 'The token pool could not be reached. Try again in a minute.');
  }
}
