# WarEra tools API proxy

Cloudflare Worker that fronts every external API the toolkit uses. It exists
for one reason: **the game API token must never reach the browser.** The Worker
holds it as a Cloudflare secret and injects it server-side, and adds the CORS
headers the upstream APIs don't send.

## Routes

| Path | Upstream | Token |
|------|----------|-------|
| `/trpc/*` | `https://api2.warera.io/trpc/*` | injects `x-api-key` from the key pool |
| `/pool/tokens` | the game, to check the token works and whose it is | the token being lent |
| `/pool` | - | reports who lends a token and the pool's busiest minute today |
| `/notify-discord` | `$DISCORD_WEBHOOK_URL` | webhook URL is the secret |
| `/healthz` | - | reports pool size and how many keys are cooling |

`/trpc` is a transparent proxy for queries: path and query go upstream
unchanged, and the upstream status and body come back unchanged. Two
exceptions, both refused before a key is picked:

- **Mutations** (anything but GET/HEAD) get a 405. They would act on the
  accounts that own the pooled keys.
- **Account-scoped procedures** get a 403: `getMe`, `getMine` and `getMy*` in any
  namespace (`employee.getMyEmployees`, `manager.getMyJob`…), all of
  `employeeEvent.*` and `userFavoriteGif.*`, and the inventory calls that take
  no input (`inventory.getManageableInventories`, `…EntitiesIds`,
  `inventory.equippedItems`). They answer for whoever owns the key, so through
  the pool they'd leak the key owners' data, a different account per request.
  The game itself refuses API keys on most other account calls ("API tokens
  cannot access this endpoint"). Tools that need a player's own data (the
  training page's events view) call `api2.warera.io` straight from the browser
  with the player's key, which the game API allows cross-origin.
`shared.js` reads tRPC's own error envelope and keys its retry
logic off the HTTP status, so rewriting it would break it.

The client's `Authorization`, `x-api-key` and `Cookie` headers are stripped
before forwarding, so a caller can't smuggle their own credentials upstream
through this proxy or override the injected token.

## The API key pool

The pool is two lists put together: `WARERA_API_KEYS`, a comma-separated list
of game API tokens kept as a secret, and the tokens players have lent, kept in
the database (see [Tokens lent by players](#tokens-lent-by-players)). A token
in both counts once. The Worker picks one **uniformly at random per request**,
rather than draining one key until it hits its limit and then moving on. Three
reasons:

- A Worker has no shared state across isolates and colos, so tracking "which
  key is exhausted" would mean KV or a Durable Object on the hot path. Random
  selection needs no state at all and distributes just as evenly.
- Draining discovers the switchover by *failing* - the active key always sits
  at the edge of its limit, so you learn it is spent by eating 429s. Spreading
  evenly only touches a limit when total load exceeds total capacity.
- Every key stays far from its ceiling, so a burst (a cron log run firing while
  someone is on the dashboard) has the whole pool's headroom to absorb it,
  instead of one key's remainder.

When a request does come back `429`, the Worker parks that key for the duration
of its `Retry-After` (default 60s, capped at 5 minutes) and retries **once** on
a different key. A single limited key is therefore invisible to the client. The
cooldown map lives in isolate memory, which is deliberate: it costs nothing,
adds no latency, and each isolate relearns a bad key within a request or two.

If the retry also 429s, every key in the pool is limited. The 429 passes
through with a `Retry-After` giving the seconds until the first key frees up
(`Access-Control-Expose-Headers` lets the browser read it), and `shared.js`
turns that into `... → rate limited. All API keys are busy. Try again in ~45s.`,
which the tools already surface via `steps.markActiveAsError()`.

A pool-wide 429 is deliberately **not** retried client-side: `shared.js` backs
off ~400ms, nowhere near a rate-limit window, so retrying would only add load to
a pool that is already saturated. If you see this regularly, the pool is
undersized - add keys.

`GET /healthz` reports the pool state, as this isolate sees it:

```json
{ "ok": true, "token": true, "keys": 5, "lent": 2, "cooling": 0, "basic": 1, "premiumProcedures": [] }
```

`keys` is the whole pool and `lent` how many of those players lent (reported
when the Worker has the database). `basic` counts keys treated as lacking
Premium. It never shows a key.

`WARERA_API_KEY` (singular) is still read when `WARERA_API_KEYS` is unset, so an
existing deployment keeps working until you set the new secret.

The game API rate-limits **per key**, not per source IP, so pool size raises the
effective ceiling roughly linearly - a single Worker calling with N keys gets N
times the throughput.

## Tokens lent by players

A player can lend their own game API token on the site. `POST /pool/tokens`
with `{ "token": "wae_…", "listed": false }` checks it with the game and stores
it in the D1 table `pool_tokens`, one row per token. Any token the game accepts
is taken: every token serves every request, so whose it is doesn't matter to
the pool.

- **Does it work, and whose is it?** One request: `employee.getMyEmployees`
  with the lent token. It needs a token, so a dead one gets `401` (`rejected`),
  and it answers for the token's owner, every employee naming them (the game
  refuses tokens on `user.getMe`). `user.getUserLite` then gives the owner's
  name and whether they have Premium: two requests in all. An account with no
  employees has a working token and no owner the game will name: its token is
  stored without one (no name, counted as without Premium), after one request.
- **One token per named player.** The game limits each account, not each
  token, so a second token from one player adds nothing. A different token
  from a player the game names takes the place of the one they lent before
  (`replaced`, keeping the first day; a `listed` sent with it applies): holding a
  token the game says is theirs is the same proof as holding the old one. A
  token without an owner can't be matched to a player, so each is a row of its
  own until the daily check names it (below). The same token again changes
  nothing except `listed` (whether the player agreed to be named).
- **Stored encrypted.** AES-GCM under the `POOL_TOKEN_KEY` secret, with the
  token's SHA-256 as associated data. That hash is the row's key; the table
  also keeps the token's last four characters. No response carries a token.
- **No taking it back here.** A player revokes or regenerates the token in the
  game, and the pool drops it once the game stops accepting it (below).

The answer is `{ status: added|replaced|unchanged, player, token: { tail,
addedAt }, listed }`, `player` being `{ userId, username, premium }` or `null`
for a token without an owner.

### How the proxy uses them

- **Read once a minute.** Each isolate keeps its own copy of the stored tokens
  and reads the table again about every minute. Only an isolate's first read
  holds a request up (two seconds at most); later reads run behind the
  response. So a token lent, or dropped as revoked, takes up to a minute to
  reach every isolate. The one that handled it reads again at once.
- **The database is never in the way.** A read that fails keeps the last list
  and is tried again 15 seconds later. Without the `DB` binding the pool is
  the secret alone and nothing is read; without a usable `POOL_TOKEN_KEY` the
  stored tokens can't be opened, so none are used. A row that does not open is
  skipped.
- **Premium.** A token stored without Premium (or without an owner) is marked as such when an isolate
  first sees it, so Premium-only requests skip it without a failed attempt.
  The mark runs out after an hour like any learnt one, which is how an owner
  who has bought Premium since is found; a stored "has Premium" that is no
  longer true is corrected by the game's first "Premium required".
- **Revoked tokens leave by themselves.** The game checks a token only on
  procedures that need one: there a dead token gets `401 "API token required"`
  (or a `207` batch with that error in it), everywhere else it is answered like
  a request with no token at all. When a lent token is refused that way, the
  Worker puts it to the game once more on `employee.getMyWorkforceSummary`,
  which every working token gets. A second 401 deletes the row, drops the
  token from the isolate's list and retries the request on another key, at
  most two such tokens per request. Any other answer deletes nothing: the
  refusal passes through, and a token that passed the check is not checked
  again for ten minutes. The second look is there because a 401 from one
  procedure says nothing certain about the token, and anyone can send the
  proxy a request. Keys from the secret are never checked or removed.
- **Checked once a day.** A revoked token would otherwise stay on the roster
  until a request that needs a token happened to pick it, and a row's name and
  Premium would stay as they were on the day it was lent. So a Cron Trigger
  (`[triggers]` in `wrangler.toml`, 04:17 UTC) puts every stored token to the
  game on `employee.getMyWorkforceSummary`: one the game refuses is deleted,
  one it accepts has its `checked_at` moved, and one it could not be asked
  about is left exactly as it is. A token without an owner is checked on
  `employee.getMyEmployees` instead (one request all the same), so if the
  account has hired since, the row gets its owner. The pool keeps one token
  per player: if another row already holds that player, this one is deleted,
  and of several ownerless rows that turn out to be the same player in one
  run, the one lent first is kept (in the same transaction, and only while
  the row kept for that player is still there, so a lend during the run
  can't leave the player without one). The owners' names and Premium are then read
  again with `user.getUserLite`, 20 players to a request; a player the game no
  longer finds keeps their row and old name. Everything is written in one
  transaction at the end, so a run with the game down changes nothing. A run
  checks 40 tokens at most, those checked longest ago first, because
  Cloudflare's free plan allows one run 50 requests: with more tokens stored
  than that, a full round takes more than a day (run the trigger more often
  then). The run's requests are counted in the pool's load. Without the `DB`
  binding or a usable `POOL_TOKEN_KEY` it does nothing.

### What the site shows of the pool

`GET /pool` is what the site's page about lending is drawn from. It is open
like the proxy itself, and carries nothing private:

```json
{
  "tokens": 7,
  "requestsPerToken": 500,
  "roster": [
    { "username": "some_player", "premium": true, "since": "2026-11-12" },
    { "username": null, "premium": false, "since": "2026-11-20" }
  ],
  "busiest": { "requests": 2140, "minute": "2026-11-20T19:32Z" }
}
```

- **`tokens`** is the whole pool: the secret's keys and the lent tokens, a
  token that is both counted once. `tokens × requestsPerToken` is what the
  pool may send the game in a minute.
- **`roster`** has one entry per lent token, longest-lending first. A player
  the game names holds one, so its length is the number of players, except
  that an account the game can't name yet may be behind more than one entry
  until the daily check names it and keeps one. The secret's keys are not
  in it. `username` is `null` unless the player agreed to be named and the
  game names them, so a lender without an owner looks like one who chose not
  to be named. An entry has no id and nothing of the token; `since` is the
  day it was lent, not the moment.
- **`requestsPerToken`** is the game's own `ratelimit-limit` response header,
  not a number written down here. A dead or missing token is answered at the
  lower anonymous limit, so the highest value seen is kept, and a lower one
  replaces it only after the higher has gone unseen for a day. It is stored
  in the `pool_limit` table, so a new isolate has it at once. `null` until
  some response has carried it.
- **`busiest`** is the minute of the current UTC day in which the proxy sent
  the game the most requests, retries and token checks included.
  `{ "requests": 0, "minute": null }` on a day without any.

Each isolate counts what it sends per minute and, once a minute at most,
adds the minutes that have ended to the `pool_load` table behind a response.
The write adds to the row, so a minute's row is the total over all isolates.
Rows older than two days are deleted with the same write. A count that could
not be written is kept for the next write (for up to an hour); the last
minute of an isolate that is shut down before its next request is lost, so
the meter can read a little low, never high.

The answer is kept for 30 seconds per isolate (and sent with
`Cache-Control: max-age=30`), so page loads don't each query the database. A
token lent, or dropped as revoked, through the same isolate shows at once. While the
database fails, an isolate serves its last answer.

Errors come back as `{ "error": { "code", "message" } }` with the codes
`bad_request`, `bad_format`, `rejected`, `game_unavailable`,
`too_many`, `site_only`, `not_configured` and `store_unavailable`. The `POST`
route only answers requests carrying one of `ALLOWED_ORIGINS`, and tries are
capped per address. After both, a body over 2 KB is refused with `413`
(`bad_request`): at once when its `Content-Length` says so, else as soon as
the stream passes the cap, without reading the rest. Without the `DB` binding or a usable `POOL_TOKEN_KEY`,
both routes answer
`not_configured`; without the binding nothing is counted either.

## Which game endpoints actually need the token

Most read endpoints are public - `country.getAllCountries`, `country.getCountryById`
and `search.searchAnything` all answer unauthenticated. The rest return
`{"error":{"message":"API token required","code":-32001}}` with HTTP 401.
Known token-gated endpoints in use here: `transaction.getPaginatedTransactions`
(the wealth log). `worker.getWorkers` (clock-in wages) was removed in v0.27
and now returns 404. The new `work.getStatsByCompany` / `work.getStatsByUserId`
are token-gated but readable. At the v0.27 launch the employee endpoints refused tokens
with 403 "API tokens cannot access this endpoint"; on 2026-10-27 they were opened
to tokens. `employee.getCompanyEmployees`, `getCompanyRoster`, `getCompanyEstimate`,
`getManagerPointValue` and `getById` work for any company or employee. The
`getMy*` and `employeeEvent.*` ones work too but are blocked here (see Routes).

Note the game API **403s on an empty User-Agent**. The Worker always sends its
own, and does not forward the browser's.

## Deploying

```bash
cd worker
pnpm install -g wrangler # or pnpx wrangler
wrangler login

wrangler secret put WARERA_API_KEYS         # required (comma-separated)
wrangler secret put DISCORD_WEBHOOK_URL     # optional

wrangler deploy
```

Then edit `wrangler.toml`'s `ALLOWED_ORIGINS` to list the site's real origin(s)
and redeploy.

## Where the site references it

The deployed origin is `https://warera-proxy.0x5ca1ab1e.workers.dev`, and it is
already wired into the site. If the Worker ever moves again, these are the
files to change:

```bash
OLD="https://warera-proxy.0x5ca1ab1e.workers.dev"
NEW="https://your-new-worker.workers.dev"
grep -rl "$OLD" --include='*.js' --include='*.py' . | xargs sed -i "s|$OLD|$NEW|g"
```

That covers `js/shared.js` (`API_BASE`) and the wealth log script
(`wealth_log.py`).

## Local development

```bash
cp .dev.vars.example .dev.vars   # fill in WARERA_API_KEYS
wrangler d1 migrations apply warera-tools --local   # the token pool's tables
wrangler dev                     # http://localhost:8787
```

To run the daily check of the lent tokens by hand:

```bash
curl "http://localhost:8787/cdn-cgi/local/scheduled?cron=17+4+*+*+*"
```

`.dev.vars` is gitignored. `http://localhost` is already in
`ALLOWED_ORIGINS` so the site's own dev server can call a local development Worker.
