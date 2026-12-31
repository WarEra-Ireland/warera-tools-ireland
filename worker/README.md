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
| `/wealth/<userId>` | - | a player's stored wealth readings |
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
  cannot access this endpoint").

`shared.js` reads tRPC's own error envelope and keys its retry
logic off the HTTP status, so rewriting it would break it.

The client's `Authorization`, `x-api-key` and `Cookie` headers are stripped
before forwarding, so a caller can't smuggle their own credentials upstream
through this proxy or override the injected token.

## The API key pool

The pool is two lists put together: `WARERA_API_KEYS`, a comma-separated list
of game API tokens kept as a secret, and the tokens players have lent, kept in
the database (see [Tokens lent by players](#tokens-lent-by-players)). A token
in both counts once. The Worker picks one **at random per request**. A key that
comes back `429` is parked for its `Retry-After` (60 seconds without one, 5
minutes at most) and the request is tried once more on another key, so the
client doesn't see a single limited key.

If the retry is limited too, the 429 passes through with the game's own
`Retry-After`, or the seconds until the first parked key frees up. `shared.js`
waits that long and tries again. If you see this regularly, the pool is
undersized: add keys.

`GET /healthz` reports the pool state, as this isolate sees it:

```json
{ "ok": true, "token": true, "keys": 5, "lent": 2, "cooling": 0, "basic": 1, "premiumProcedures": [] }
```

`keys` is the whole pool and `lent` how many of those players lent (reported
when the Worker has the database). `basic` counts keys treated as lacking
Premium. It never shows a key.

`WARERA_API_KEY` (singular) is still read when `WARERA_API_KEYS` is unset, so an
existing deployment keeps working until you set the new secret.

The game API limits each account, not the source IP, so keys from N accounts
give about N times the throughput.

## Tokens lent by players

A player can lend their own game API token on the site. `POST /pool/tokens`
with `{ "token": "wae_…", "listed": false }` checks it with the game and stores
it in the D1 table `pool_tokens`, one row per token. Any token the game accepts
is taken: every token serves every request, so whose it is doesn't matter to
the pool.

- **One token per named player.** The game names a token's owner only through
  the account's employees. A new token from a player it names takes the place of
  their old one (`replaced`); a token whose owner it can't name is stored
  without one until the daily check names it. The same token again changes only
  `listed` (whether the player agreed to be named).
- **Stored encrypted** under the `POOL_TOKEN_KEY` secret. No response carries a
  token, only its last four characters.
- **No taking it back here.** A player revokes or regenerates the token in the
  game, and the pool drops it once the game stops accepting it (below).

The answer is `{ status: added|replaced|unchanged, player, token: { tail,
addedAt }, listed }`, `player` being `{ userId, username, premium }` or `null`
for a token without an owner.

### How the proxy uses them

- A token lent, or dropped as revoked, takes up to a minute to reach every
  isolate.
- Without the `DB` binding or a usable `POOL_TOKEN_KEY` no lent token is used
  and the pool is the secret alone. A database that fails leaves each isolate
  with the last list it read.
- A lent token the game refuses twice is deleted, and the request goes to
  another key. Keys from the secret are never checked or removed.
- Once a day (`[triggers]` in `wrangler.toml`) every stored token is checked
  with the game: a refused one is deleted, and the owners' names and Premium are
  read again. A run checks 40 tokens, those checked longest ago first, because
  Cloudflare's free plan allows one run 50 requests. With more tokens than that,
  run the trigger more often.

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

The counts are written about once a minute, so the meter can read a little low,
never high. The answer is kept for 30 seconds per isolate (and sent with
`Cache-Control: max-age=30`). While the database fails, an isolate serves its
last answer.

Errors come back as `{ "error": { "code", "message" } }` with the codes
`bad_request`, `bad_format`, `rejected`, `game_unavailable`,
`too_many`, `site_only`, `not_configured` and `store_unavailable`. The `POST`
route only answers requests carrying one of `ALLOWED_ORIGINS` or a browser
extension's origin (any extension's: Firefox gives each install one of its own,
so ours can't be told apart), and tries are
capped per address. After both, a body over 2 KB is refused with `413`
(`bad_request`): at once when its `Content-Length` says so, else as soon as
the stream passes the cap, without reading the rest. Without the `DB` binding or a usable `POOL_TOKEN_KEY`,
both routes answer
`not_configured`; without the binding nothing is counted either.

## The nightly wealth readings

Every evening the Worker reads what each citizen of The Emerald Accord's member
countries is worth (`stats.wealth` of `user.getUserById`, public on every
profile) and stores one reading a player and UTC day, for 365 days.

- **Runs.** A Cron Trigger starts one every minute from 23:00 to 23:59 UTC. The
  first lists the players, each later one reads 50 of those who have no reading
  yet, and once nobody is left the rest end at once. Small runs, because the
  free plan gives each 10 ms of processing; 950 players take about 20.
- **Failures.** A run that fails changes nothing, and the next takes up what it
  left. While a country's list fails, listing is tried again until 23:10; then
  the players of the last listing are read in its place.
- **The day** is that of the moment a run was scheduled for, even if it starts
  after midnight.
- **Tables.** `wealth_snapshots` has the readings, `wealth_players` everyone
  seen, and `wealth_days` a row a day: how many were listed, and `done_at` once
  all were read. A day without a `done_at` is one with readings missing.

The requests go through the key pool and are counted with the others.

`GET /wealth/<userId>` gives a player's readings, oldest first, one a day and
365 at most:

```json
{
  "userId": "0123456789abcdef01234567",
  "username": "some_player",
  "snapshots": [
    { "t": "2026-12-30T23:01:00.000Z", "total": 1234.57, "companies": 1000, "items": 200, "money": 30.5, "equipments": 4.07, "weapons": 0 }
  ]
}
```

A figure the game didn't give is left out. A player without readings is a `404`
(`no_readings`), a malformed id a `400` (`bad_request`), and a missing or failing
database a `503` (`not_configured`, `store_unavailable`), in the error shape of
the pool's routes. The answer is read from the database each time.

## Which game endpoints actually need the token

Most read endpoints are public - `country.getAllCountries`, `country.getCountryById`
and `search.searchAnything` all answer unauthenticated. The rest return
`{"error":{"message":"API token required","code":-32001}}` with HTTP 401.
Among those in use here, `transaction.getPaginatedTransactions`,
`work.getStatsByCompany`, `work.getStatsByUserId` and `employee.*` need a token.
`employee.getCompanyEmployees`, `getCompanyRoster`, `getCompanyEstimate`,
`getManagerPointValue` and `getById` work for any company or employee. The
`getMy*` and `employeeEvent.*` ones work too but are blocked here (see Routes).

Note the game API **403s on an empty User-Agent**. The Worker always sends its
own, and does not forward the browser's.

## Deploying

```bash
cd worker
pnpm install -g wrangler # or pnpx wrangler
wrangler login

# Once: the database of the lent tokens, the request counts and the wealth
# readings. Put the id `create` prints in wrangler.toml's database_id, in
# place of the zeros.
wrangler d1 create warera-tools
wrangler d1 migrations apply warera-tools --remote   # again after each new migration

wrangler secret put WARERA_API_KEYS         # required (comma-separated)
openssl rand -base64 32                     # a new POOL_TOKEN_KEY: keep a copy
wrangler secret put POOL_TOKEN_KEY          # needed for lent tokens

wrangler deploy
```

Tokens lent under one `POOL_TOKEN_KEY` can't be read under another: if the key
is lost or changed, empty `pool_tokens` and have the players lend again.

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
cp .dev.vars.example .dev.vars   # fill in WARERA_API_KEYS, and POOL_TOKEN_KEY for the token pool
wrangler d1 migrations apply warera-tools --local   # the database's tables
wrangler dev                     # http://localhost:8787
```

To run the daily check of the lent tokens by hand:

```bash
curl "http://localhost:8787/cdn-cgi/local/scheduled?cron=17+4+*+*+*"
```

And one run of the wealth readings, the first of a day listing the players
(`time` is the moment it is for, in epoch ms, now if left out):

```bash
curl "http://localhost:8787/cdn-cgi/local/scheduled?cron=*+23+*+*+*"
```

`.dev.vars` is gitignored. The example's `ALLOWED_ORIGINS` lets in the site
served from port 8000 (`http://localhost:8000` and `http://127.0.0.1:8000`); add
the origin of any other port or host you serve it from.
