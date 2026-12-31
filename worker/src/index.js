/*
 *  WarEra tools API proxy - Cloudflare Worker
 *
 *  The browser must never see the game API token, so every game-data
 *  request goes through here: the Worker holds the token(s) as a secret,
 *  injects one server-side, and adds the CORS headers the game API does
 *  not send. Routes:
 *
 *    /trpc/*             -> https://api2.warera.io/trpc/*   (+ x-api-key)
 *    /pool/tokens        -> a player lends a token to the key pool, which
 *                           /trpc then picks from beside the secret's keys
 *    /pool               -> who lends, and the pool's busiest minute today
 *    /wealth/<userId>    -> a player's stored wealth readings
 *
 *  Cron Triggers have every lent token checked with the game once a day, and
 *  read what the alliance's players are worth every night.
 */

import { GAME_API, UPSTREAM_UA } from './upstream.js';
import { handlePool, lentTokens, gameAccepts, forgetToken, refreshLent, roster, notSetUp, fail } from './pool.js';
import { loadMeter } from './load.js';
import { WEALTH_CRON, wealthRun, wealthHistory } from './wealth.js';

// Headers we never forward upstream: auth material the client has no
// business setting (we supply our own), and hop-by-hop / CF-managed ones.
const STRIPPED = new Set([
  'x-api-key', 'authorization', 'cookie', 'host', 'origin', 'referer',
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'content-length', 'user-agent',
]);

/*
 *  API key pool
 *
 *  The game API rate-limits per key, so several keys can be pooled to raise
 *  the ceiling. Keys are picked uniformly at random per request rather than
 *  drained one at a time, minimising state, keeping each key further from its
 *  limits, and leaving some headroom free for bursts of requests.
 *
 *  A key that does come back 429 is parked in `cooling` and skipped until it
 *  expires. That map is per-isolate, so each isolate relearns a bad key within
 *  a request or two.
 *
 *  Some procedures (work.getStatsByCompany, work.getStatsByUserId) only answer
 *  keys whose account has Premium, and 403 "Premium required" otherwise. The
 *  pool learns both sides from those errors: the procedure goes into
 *  `premiumProcedures`, and the key into `basicKeys` so requests for premium
 *  procedures skip it. Basic keys still serve everything else. The key mark
 *  expires, because an account can buy Premium again.
 *
 *  The pool is the secret's keys plus the tokens players have lent, which
 *  live in the database (see "Tokens lent by players" below).
 */
const cooling = new Map(); // key -> epoch ms at which it may be used again
const basicKeys = new Map(); // key -> epoch ms until which it's treated as non-Premium
const premiumProcedures = new Set();

const COOL_DEFAULT_MS = 60_000;
const COOL_MAX_MS     = 300_000;
const BASIC_KEY_TTL_MS = 3_600_000;
const PREMIUM_REQUIRED = 'Premium required';
// How a batch item says the game refused the key.
const UNAUTHORIZED = '"UNAUTHORIZED"';
// Revoked tokens one request may clear out on its way to a working key.
const MAX_REVOKED_PER_REQUEST = 2;

// Accepts either the multi-key secret or the original single-key one, so a
// deploy that has not had WARERA_API_KEYS set yet keeps working.
function apiKeys(env) {
  const raw = env.WARERA_API_KEYS || env.WARERA_API_KEY || '';
  return [...new Set(raw.split(',').map(s => s.trim()).filter(Boolean))];
}

/*
 *  Tokens lent by players
 *
 *  Each isolate keeps its own copy of the stored tokens and reads the table
 *  again about once a minute. Only the first read holds a request up, and
 *  only for a moment: later ones run behind the response, so a slow or
 *  failing database costs the proxy nothing but a stale list. A read that
 *  fails keeps the last list and is tried again sooner.
 *
 *  So a token lent through another isolate, or dropped there as revoked,
 *  takes up to a minute to show here. The isolate that handled it reads
 *  again at once.
 *
 *  Without a database binding none of this runs: the pool is the secret.
 */
const LENT_TTL_MS = 60_000;
const LENT_RETRY_MS = 15_000;
const LENT_WAIT_MS = 2_000;

const lent = {
  tokens: new Set(), // as of the last read that worked
  readAfter: 0,      // epoch ms from which the table is read again
  reading: null,     // the read in flight
  cold: true,        // the next request waits for the read
};

function readLent(env) {
  lent.readAfter = Date.now() + LENT_TTL_MS;
  lent.reading = lentTokens(env)
    .then(rows => {
      const now = Date.now();
      const tokens = new Set();
      for (const { token, premium } of rows) {
        // The stored Premium flag seeds the routing when a token is first
        // seen, saving the failed attempt that would teach it. Only then: the
        // mark has to be able to expire, or an owner who buys Premium later
        // would never be tried again.
        if (!premium && !lent.tokens.has(token)) basicKeys.set(token, now + BASIC_KEY_TTL_MS);
        tokens.add(token);
      }
      lent.tokens = tokens;
    })
    .catch(() => { lent.readAfter = Date.now() + LENT_RETRY_MS; })
    .finally(() => { lent.reading = null; });
}

// Settles when the promise does, or after `ms` if that comes first.
function within(promise, ms) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(resolve, ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// The keys a request may use: the secret's, then the lent tokens.
async function poolKeys(env, ctx) {
  const own = apiKeys(env);
  if (!env.DB) return own;
  if (Date.now() >= lent.readAfter && !lent.reading) readLent(env);
  if (lent.reading) {
    ctx.waitUntil(lent.reading);
    if (lent.cold) await within(lent.reading, LENT_WAIT_MS);
    lent.cold = false;
  }
  return [...new Set([...own, ...lent.tokens])];
}

// The table's rows changed here: the next request reads them first.
function lentChanged() {
  lent.readAfter = 0;
  lent.cold = true;
  board.until = 0;
}

/*
 *  What the site shows of the pool (GET /pool)
 *
 *    { tokens, requestsPerToken, roster: [{ username, premium, since }],
 *      busiest: { requests, minute } }
 *
 *  `tokens` times `requestsPerToken` is what the pool may send the game in a
 *  minute, and `busiest` is the most it did send in one minute today (UTC).
 *  The roster is the players who lend, so the secret's keys are counted in
 *  `tokens` and not listed. `requestsPerToken` is null until a response from
 *  the game has said it; `busiest.minute` is null on a day without requests.
 *
 *  The answer is kept for half a minute per isolate, so page loads don't each
 *  query the database, and the last one is served while the database fails.
 */
const BOARD_TTL_MS = 30_000;
const BOARD_RETRY_MS = 5_000;
const load = loadMeter();
const board = { body: null, until: 0, reading: null };

async function poolBoard(env) {
  if (Date.now() < board.until) return board.body;
  board.reading ??= Promise.all([roster(env, apiKeys(env)), load.read(env)])
    .then(([lenders, usage]) => {
      board.body = {
        tokens: lenders.tokens,
        requestsPerToken: usage.requestsPerToken,
        roster: lenders.roster,
        busiest: usage.busiest,
      };
      board.until = Date.now() + BOARD_TTL_MS;
    })
    .finally(() => { board.reading = null; });
  try {
    await board.reading;
  } catch (err) {
    if (!board.body) throw err;
    board.until = Date.now() + BOARD_RETRY_MS;
  }
  return board.body;
}

async function poolStatus(request, env, ctx) {
  if (request.method !== 'GET') return fail(405, 'bad_request', 'GET required');
  const missing = await notSetUp(env);
  if (missing) return missing;
  // A visit is a chance to write what this isolate has counted.
  load.save(env, ctx);
  try {
    const body = await poolBoard(env);
    return { status: 200, body, headers: { 'Cache-Control': `public, max-age=${BOARD_TTL_MS / 1000}` } };
  } catch {
    return fail(503, 'store_unavailable', 'The token pool could not be reached. Try again in a minute.');
  }
}

/*
 *  A player's wealth readings (GET /wealth/<userId>). Public like the figures
 *  themselves. 404 only for a player with none: the site shows that as a
 *  history yet to start, so nothing that went wrong may be answered with it.
 */
async function wealthOf(request, env, userId) {
  if (request.method !== 'GET') return fail(405, 'bad_request', 'GET required');
  if (!/^[0-9a-f]{24}$/.test(userId)) return fail(400, 'bad_request', 'That is not a player id.');
  if (!env.DB) return fail(503, 'not_configured', 'Wealth readings are not set up on this server.');
  try {
    const body = await wealthHistory(env.DB, userId);
    return body ? { status: 200, body } : fail(404, 'no_readings', 'No wealth readings for this player yet.');
  } catch {
    return fail(503, 'store_unavailable', 'The wealth readings could not be reached. Try again in a minute.');
  }
}

/*
 *  A lent token the game refused: was it revoked? The game answers 401 on a
 *  procedure that needs a token when the token no longer works, and that is
 *  the only sign there is, since procedures that need none answer a dead
 *  token like anyone else. But a 401 from a procedure this proxy has never
 *  seen proves nothing about the token, and a row is not deleted on that: the
 *  token is put to the game once more on a call that every working token
 *  gets. Only a second 401 there takes it out of the pool and the table.
 *
 *  A token that passes is vouched for a while, so a procedure that refuses
 *  everyone does not cost a check per request.
 */
const VOUCH_MS = 600_000;
const vouched = new Map(); // token -> epoch ms until which a 401 is not its fault

async function revoked(env, ctx, token) {
  const now = Date.now();
  if (vouched.get(token) > now) return false;
  load.sent(env);
  const accepted = await gameAccepts(token);
  if (accepted) vouched.set(token, now + VOUCH_MS);
  if (accepted !== false) return false;

  lent.tokens.delete(token);
  vouched.delete(token);
  // If the delete fails the next read brings the token back, and the next
  // refusal ends up here again.
  ctx.waitUntil(forgetToken(env, token).then(() => { board.until = 0; }, () => {}));
  return true;
}

const isCooling = (key, now) => cooling.get(key) > now;
const isBasic = (key, now) => basicKeys.get(key) > now;

/*
 *  Prefers a key that is neither cooling nor already tried on this request.
 *  Falls back to any untried key, then to anything at all: a request against
 *  a rate-limited key still has a chance of succeeding (the window may have
 *  rolled over), which beats returning an error we invented ourselves.
 *
 *  For a request that needs Premium, keys known to lack it are dropped first,
 *  unless that leaves none: then the request goes out anyway and the client
 *  sees the game's own "Premium required" error.
 */
function pickKey(keys, tried, needsPremium) {
  const now = Date.now();
  if (needsPremium) {
    const premium = keys.filter(k => !isBasic(k, now));
    if (premium.length) keys = premium;
  }
  const fresh = keys.filter(k => !tried.includes(k) && !isCooling(k, now));
  const untried = fresh.length ? fresh : keys.filter(k => !tried.includes(k));
  const pool = untried.length ? untried : keys;
  return pool[Math.floor(Math.random() * pool.length)];
}

// Retry-After is either delta-seconds or an HTTP date; anything unparseable
// falls back to the default cooldown.
function coolFor(header) {
  if (!header) return COOL_DEFAULT_MS;
  const secs = Number(header);
  const ms = Number.isFinite(secs)
    ? secs * 1000
    : Date.parse(header) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return COOL_DEFAULT_MS;
  return Math.min(ms, COOL_MAX_MS);
}

// Seconds until the first parked key frees up, for the Retry-After we hand
// back on a pool-wide 429.
function soonestCooldownSecs(keys) {
  const now = Date.now();
  const waits = keys.map(k => cooling.get(k)).filter(until => until > now);
  return Math.ceil((Math.min(...waits) - now) / 1000);
}

/*
 *  Account-scoped procedures answer for whoever owns the API key. Through
 *  this proxy that's a random key from the pool, so they'd hand the pool
 *  owners' employees, events and jobs to anyone who asked, and a different
 *  account each time. Mutations would act on those accounts. Neither is
 *  forwarded.
 *
 *  Matches getMe, getMine and getMy* in any namespace, every
 *  employeeEvent procedure (getHistory only answers for the key's own
 *  employees), every userFavoriteGif procedure (the key owner's starred chat
 *  GIFs), and the inventory procedures that answer for the key owner only.
 *  The game refuses API keys on most other account calls itself.
 */
const ACCOUNT_SCOPED = [
  /\.get(?:Me|Mine|My)(?![a-z])/, /^employeeEvent\./, /^userFavoriteGif\./,
  // Owner-scoped without the naming: they take no input and answer for the key.
  /^inventory\.(?:getManageableInventories(?:EntitiesIds)?|equippedItems)(?![a-z])/,
];
const accountScoped = procs => procs.find(p => ACCOUNT_SCOPED.some(re => re.test(p)));

// tRPC batches name several procedures in one path: /a.b,c.d?batch=1.
function procedures(path) {
  let decoded = path.replace(/^\//, '');
  try { decoded = decodeURIComponent(decoded); } catch { /* keep it raw */ }
  return decoded.split(',').filter(Boolean);
}

/*
 *  Procedures a 403/207 body says need Premium. A whole-request failure is a
 *  single error envelope; a batch is an array with one envelope per item.
 */
function premiumFailures(text) {
  if (!text.includes(PREMIUM_REQUIRED)) return [];
  let parsed;
  try { parsed = JSON.parse(text); } catch { return []; }
  return (Array.isArray(parsed) ? parsed : [parsed])
    .filter(item => item?.error?.message === PREMIUM_REQUIRED)
    .map(item => item.error.data?.path)
    .filter(Boolean);
}

/*
 *  ALLOWED_ORIGINS is a comma-separated list. A request with no Origin
 *  (curl, the GitHub Actions log scripts) is allowed through - CORS only
 *  constrains browsers, and blocking it would break the data logs.
 *
 *  A browser extension's origin is allowed too: the in-game tools'
 *  requests are sent from their extension's own frame, whose origin
 *  differs by browser and, in Firefox, by install, so it can't be listed.
 */
const EXTENSION_ORIGIN = /^(?:chrome|moz)-extension:\/\//;
function allowedOrigin(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin) return null;
  if (EXTENSION_ORIGIN.test(origin)) return origin;
  const list = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  return list.includes(origin) ? origin : false;
}

function corsHeaders(origin) {
  const h = new Headers();
  if (origin) {
    h.set('Access-Control-Allow-Origin', origin);
    h.set('Vary', 'Origin');
  } else {
    h.set('Access-Control-Allow-Origin', '*');
  }
  h.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  h.set('Access-Control-Allow-Headers', 'Content-Type');
  // The upstream rate-limit headers pass through untouched, but a browser
  // hides response headers from fetch() unless they're listed here. shared.js
  // reads Retry-After to decide how long to wait after a 429 (the game API
  // allows 500 requests per minute per token), so without this the tools can
  // see the 429 but not how long the window has left, and back off blind.
  h.set('Access-Control-Expose-Headers',
    'retry-after, ratelimit-limit, ratelimit-remaining, ratelimit-reset, ratelimit-policy');
  h.set('Access-Control-Max-Age', '86400');
  return h;
}

function json(body, status, origin, extra = {}) {
  const h = corsHeaders(origin);
  h.set('Content-Type', 'application/json');
  for (const [name, value] of Object.entries(extra)) h.set(name, value);
  return new Response(JSON.stringify(body), { status, headers: h });
}

/*
 *  Sends a query to the game on the pool's keys. `keys` is the key pool,
 *  never empty; `path` starts with '/'. Gives the game's last answer, its
 *  body where it had to be read (null otherwise), and the keys left in the
 *  pool. Throws when the game can't be reached.
 */
async function send({ method = 'GET', path, search, headers }, env, ctx, keys) {
  const target = `${GAME_API}${path}${search}`;
  headers.set('User-Agent', UPSTREAM_UA);

  // One retry on 429 or "Premium required", on a different key. More than
  // that would just queue up behind a limit that is ours in aggregate, and
  // the client retries too. A revoked token does not use the retry up.
  // Every attempt is counted: a retry spends the limit like any request.
  let maxAttempts = Math.min(2, keys.length);
  const procs = procedures(path);
  const tried = [];
  let dropped = 0;
  let upstream;
  let bufferedBody = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const needsPremium = procs.some(p => premiumProcedures.has(p));
    const key = pickKey(keys, tried, needsPremium);
    tried.push(key);
    headers.set('x-api-key', key);

    load.sent(env);
    upstream = await fetch(target, { method, headers });

    bufferedBody = null;
    load.limitSeen(upstream.headers.get('ratelimit-limit'));

    const { status } = upstream;
    if (status === 403 || status === 207) bufferedBody = await upstream.text();

    // The whole request refused, or a batch with a refused item in it.
    const refused = status === 401 || (status === 207 && bufferedBody.includes(UNAUTHORIZED));
    if (refused && lent.tokens.has(key) && dropped < MAX_REVOKED_PER_REQUEST && await revoked(env, ctx, key)) {
      dropped += 1;
      keys = keys.filter(k => k !== key);
      const untried = keys.filter(k => !tried.includes(k)).length;
      maxAttempts = Math.min(maxAttempts + 1, tried.length + untried);
      // No key left to try: the refusal passes through.
      if (attempt >= maxAttempts) break;
      if (bufferedBody === null) upstream.body?.cancel();
      continue;
    }

    if (bufferedBody !== null) {
      const failed = premiumFailures(bufferedBody);
      if (!failed.length) break;
      failed.forEach(p => premiumProcedures.add(p));
      basicKeys.set(key, Date.now() + BASIC_KEY_TTL_MS);
      // Retry only if some untried key might have Premium.
      const now = Date.now();
      if (!keys.some(k => !tried.includes(k) && !isBasic(k, now))) break;
      continue;
    }

    if (status !== 429) break;

    cooling.set(key, Date.now() + coolFor(upstream.headers.get('Retry-After')));
    // Last attempt: pass the 429 through, so shared.js sees the real status.
    if (attempt === maxAttempts) break;
    upstream.body?.cancel();
  }
  return { upstream, bufferedBody, keys };
}

// A query of the Worker's own, as the parsed answer. Throws when there is none.
async function askGame(path, search, env, ctx) {
  const keys = await poolKeys(env, ctx);
  if (!keys.length) throw new Error('game API token not configured');
  const { upstream, bufferedBody } = await send({ path, search, headers: new Headers() }, env, ctx, keys);
  if (!upstream.ok) {
    if (bufferedBody === null) upstream.body?.cancel();
    throw new Error(`the game answered ${upstream.status}`);
  }
  return JSON.parse(bufferedBody ?? await upstream.text());
}

// Passes a client's query on to the game, and the answer back.
async function proxy(request, env, ctx, origin, pool) {
  const url = new URL(request.url);
  const headers = new Headers();
  for (const [name, value] of request.headers) {
    if (!STRIPPED.has(name.toLowerCase())) headers.set(name, value);
  }

  let sent;
  try {
    sent = await send({
      method: request.method,
      path: url.pathname.slice('/trpc'.length), // keeps the leading '/'
      search: url.search,
      headers,
    }, env, ctx, pool);
  } catch (err) {
    // Network-level failure. 502 so shared.js isTransientError retries it.
    return json({ error: { message: `upstream unreachable: ${err.message}` } }, 502, origin);
  }
  const { upstream, bufferedBody, keys } = sent;

  // Pass the upstream status and body through untouched - the tools read
  // tRPC's own error envelope, and shared.js keys retry off the status.
  const out = new Headers(upstream.headers);
  for (const [name, value] of corsHeaders(origin)) out.set(name, value);
  out.delete('set-cookie');
  // A body read for inspection is already decoded, so its length and
  // encoding headers no longer describe it.
  if (bufferedBody !== null) {
    out.delete('content-length');
    out.delete('content-encoding');
  }

  // Pool-wide 429: tell the client how long the whole pool is parked for, so
  // it can say something better than "HTTP 429". Upstream's own Retry-After
  // wins if it sent one.
  if (upstream.status === 429 && !out.has('Retry-After')) {
    out.set('Retry-After', String(soonestCooldownSecs(keys)));
  }
  return new Response(bufferedBody ?? upstream.body, { status: upstream.status, headers: out });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = allowedOrigin(request, env);

    if (origin === false) {
      return json({ error: 'origin not allowed' }, 403, null);
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (url.pathname === '/healthz') {
      const keys = await poolKeys(env, ctx);
      const now = Date.now();
      return json({
        ok: true,
        token: keys.length > 0,
        keys: keys.length,
        // How many of them players lent. Reported when there is a database.
        ...(env.DB ? { lent: keys.filter(k => lent.tokens.has(k)).length } : {}),
        cooling: keys.filter(k => isCooling(k, now)).length,
        // Keys seen answering "Premium required" in this isolate.
        basic: keys.filter(k => isBasic(k, now)).length,
        premiumProcedures: [...premiumProcedures],
      }, 200, origin);
    }
    if (url.pathname === '/pool') {
      const out = await poolStatus(request, env, ctx);
      return json(out.body, out.status, origin, out.headers);
    }
    if (url.pathname.startsWith('/pool/')) {
      // `origin` is a string only for a request from the site or a browser extension.
      const out = await handlePool(request, env, url, Boolean(origin));
      if (request.method === 'POST' && out.status === 200) lentChanged();
      return json(out.body, out.status, origin, out.headers);
    }
    if (url.pathname.startsWith('/wealth/')) {
      const out = await wealthOf(request, env, url.pathname.slice('/wealth/'.length));
      return json(out.body, out.status, origin, out.headers);
    }
    if (url.pathname.startsWith('/trpc/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json({ error: { message: 'Only queries (GET) are proxied; mutations would act on the pool keys\' accounts' } }, 405, origin);
      }
      const blocked = accountScoped(procedures(url.pathname.slice('/trpc'.length)));
      if (blocked) {
        return json({ error: { message: `${blocked} answers for the API key's owner, so it isn't proxied. Call it with your own key.` } }, 403, origin);
      }
      const keys = await poolKeys(env, ctx);
      if (!keys.length) return json({ error: 'game API token not configured' }, 503, origin);
      const answer = await proxy(request, env, ctx, origin, keys);
      load.save(env, ctx);
      return answer;
    }

    return json({ error: 'not found' }, 404, origin);
  },

  /*
   *  The Cron Triggers: the nightly wealth readings, and the daily check of
   *  the lent tokens. Their requests spend the pool's limit like any others,
   *  so they are counted. Without the database there is nothing to do, nor,
   *  for the tokens, without a usable key.
   */
  async scheduled(event, env, ctx) {
    if (event.cron === WEALTH_CRON) {
      try {
        await wealthRun(env, event.scheduledTime, (path, search) => askGame(path, search, env, ctx));
      } finally {
        load.save(env, ctx);
      }
      return;
    }
    if (await notSetUp(env)) return;
    try {
      await refreshLent(env, apiKeys(env), () => load.sent(env));
    } finally {
      lentChanged();
      load.save(env, ctx);
    }
  },
};
