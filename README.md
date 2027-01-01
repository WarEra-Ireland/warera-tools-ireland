# War Era tools

An Irish player's toolkit for [War Era](https://app.warera.io/). Live at [we.hawtre.net](https://we.hawtre.net).

This is a static site: plain HTML, CSS, and vanilla JavaScript with no build step, no framework, and no bundler. You edit files, refresh the page, done. The one exception is the employee model, a Rust crate built to WebAssembly (`wasm/`), which CI builds for the deploy. Everything runs in the browser. The only backend is a thin Cloudflare Worker that proxies the game's API and holds a couple of secrets.

> **Game version note.** War Era v0.27 (2026-10-25) replaced the player job market with NPC employees and removed Entrepreneurship, specialisation, deposits and party ethics. Several tools below were built on the old mechanics and are now broken or obsolete.

## Quick start

Clone the repo and serve the folder over HTTP. You can't open `index.html` with `file://` because the tools use `fetch` and the Web Crypto API, both of which need a real origin.

```bash
python3 -m http.server 8000
# then open http://localhost:8000
```

Any static server works (`npx serve`, VS Code Live Server, etc.). Only the pages that use the employee model (Training, Top products, the Fighting Build Optimiser and the Skill Point Advisor) need one more step first, because the model's build (`js/wasm/`) isn't in git: `wasm/fetch.sh` downloads the one CI built on `main` (needs the GitHub CLI, logged in), or `wasm/build.sh` builds it from `wasm/` (needs Rust; see [`wasm/README.md`](wasm/README.md)).

Turn the browser cache off while you preview (devtools' "Disable cache"). The `?v=` tags in `index.html` are only stamped from the files' contents when the site deploys, so locally they never change and the browser keeps serving its cached copy of a changed file.

On `localhost` the site calls a local Worker at `http://localhost:8787` (see [`worker/README.md`](worker/README.md)):

```bash
cd worker && npx wrangler dev --port 8787 --ip 127.0.0.1   # needs worker/.dev.vars with a game API key
```

The production Worker only accepts the live site's origin, so previews on another host (e.g. Tailscale) pass `?proxy=<worker origin>`, which the router keeps in front of the `#` so it survives navigation (nothing is stored): `https://<host>:8000/?proxy=https://<host>:8787#training`. That origin must also be in `.dev.vars` `ALLOWED_ORIGINS`. `#lend-token` sends a token only to the production Worker or a loopback one (`localhost`, `127.0.0.1`, `[::1]`), so a preview whose `?proxy=` names a Worker on another host (Tailscale included) can read the pool but can't lend.

## Files kept in the browser

GitHub Pages gives every file a new date at each deploy, so browsers would download the whole site again after every data deploy. On the live site a service worker (`sw.js`) therefore answers for the scripts, the styles and the employee model from copies the browser keeps (`js/keep-files.js`) until their contents, and so their `?v=` tags, change. `index.html` always comes from the network. A checkout served as it is never does this.

**To turn it off** (a player is stuck on something broken): set `keep_files=off` in `.github/scripts/assemble-site.sh` and push to `main`. At their next visit after the deploy (the page itself can be up to 10 minutes old) players' browsers drop the copies and the worker. Set it back to `on` whenever you like. Don't delete `sw.js` or revert the change instead: browsers keep a worker whose script is gone.

## How a contributor should think about this

The site is one HTML page with several hidden "views". A hash router shows one view at a time. Each tool is a self-contained script that the router switches on when its view becomes visible. Shared plumbing (the API client, formatting helpers, the loading-step UI) lives in one file that every tool depends on.

If you understand `shared.js` and the tool pattern below, you understand the whole codebase.

## Section explanations

Put explanations in an ⓘ tooltip at the top right of the section they explain. Use `sectionHelp(label, content)` from `js/section-help.js` inside a `.section-help-card`. The shared helper supports hover, keyboard focus, click or tap, Escape, and outside-click dismissal. Keep it available in desktop and phone layouts.

Use short paragraphs about the current calculation, assumptions, and limits. Keep essential warnings visible. Avoid separate “How this works” panels, repeated explanatory subtitles, API endpoint names, and game-update announcements in user-facing help.

## File structure

```
index.html        All views live here as <section class="view"> blocks
styles.css        Main stylesheet (theme variables + every tool's styles)
community.css     Styles specific to the Community tools directory
js/
  figures.js      Loaded first. Writes figures, dates and times the browser's way.
  shared.js       Loaded next. Data layer + helpers. Tools depend on this.
  toolkit.js      Home/landing shell + tab navigation
  advisor.js      Company Migration Advisor
  clockin.js      Managers
  softcap.js      Gear Softcap Advisor
  product-picker.js Top products (best product per company, v0.27)
  employee-core.js  Training card value model, no DOM (also runs in Node)
  employee-model.js Loads the employee model (WASM) on the page and in the planner worker
  wasm/           Built employee model: no-modules glue + .wasm (wasm/build.sh or wasm/fetch.sh; not in git)
  employee-training.js Employee Training (#training)
  employee-hand-view.js    A dealt hand in words and drawn (also runs in Node, as do the next nine)
  employee-hand-careers.js Every dealt hand priced and played out over simulated careers
  employee-live-sync.js    Keeps the loaded team in step with the game
  employee-priorities.js   The Planner's Train and Hire rows
  employee-events.js       The Planner's events to answer, from the extension's list
  employee-event-table.js  The game's events: answers, chances, outcomes
  employee-event-values.js What each answer is worth
  employee-event-rules.js  An event in words
  employee-profile.js      An opened employee: stats, happiness, career, assignment, traits
  employee-hire-form.js    The Hire tab
  sp-advisor-core.js Skill Point Advisor rules (cost curve, skill formulas)
  loot-core.js    Loot Advisor rules: craft costs, roll prices, the sell line, case drops (also runs in Node)
  loot.js         Loot Advisor (#loot, public; #scrap still opens it)
  battle-loot-core.js Battle Loot Finder rules: pool sizes, the damage an item takes, round end (also runs in Node)
  battle-loot.js  Battle Loot Finder (#battle-loot)
  fighting-core.js     Fighting build core: pure evaluateStrategy (damage, costs, ledger, pill phases)
  fighting-search.js   Fighting build search: deterministic, resumable frontier and role picks
  fighting-store.js    Saved fighting build snapshots (localStorage, JSON export/import)
  fighting-kept-picks.js The Dashboard card's last picks, kept in the browser, and whether they still hold
  fighting-progress.js Latest search inputs and per-worker checkpoints (IndexedDB)
  fighting-replay.js   A search's inputs as a file, and checks that a replay of it matches
  fighting-snapshot.js Fighting build input snapshot: the optimiser's only fetcher
  fighting-build.js    Fighting Build Optimiser page (#fighting-build)
  wealth.js       Wealth tracker
  token-pool-core.js Lend a token: what the page shows and says, no DOM (also runs in Node)
  token-pool.js   Lend a token (#lend-token): players add their API token to the proxy's pool
  donation-draw.js Donation Draw for the player's country
  mu.js           Military Units of the player's country
  roster.js       Battle Intel: any country's citizen roster
  battle-orders.js Battle Orders (encrypted, MoD password)
  view-router.js  Loaded last. Hash routing + view switching.
  router.js       Loads view-router.js for a page kept from before the router had that name
  keep-files.js   Keeps the site's files in the browser over deploys (live site only)
sw.js             Service worker that answers with those files (live site only)
images/           Item pictures, for the site, the extension and its install page
worker/           Cloudflare Worker: the API proxy with the key pool
wasm/             Rust crate of the employee model; see wasm/README.md
extension/        The tools inside the game's own pages, as a browser extension; see extension/README.md
```

Script load order in `index.html` matters and is fixed: `shared.js` first, then the tools, then `view-router.js` last. Shared helpers must exist before any tool runs.

The tools' tags carry `type="text/plain"` and `data-views`, so the browser leaves them to the router. It loads the scripts of the view that opens first (the tags whose `data-views` names it), then the rest, both in the order of the tags. One that fails is asked for again when its tool is opened, or once the browser is back online. So a script's tag goes below the scripts it uses, and they must name every view it names. `.github/scripts/check-views.cjs` works both out from the scripts and stops the deploy when a tag is wrong, saying which; run `node .github/scripts/check-views.cjs .` after adding a script or a use of another one (it needs the built model in `js/wasm/`).

## Architecture

### Views and routing

Every view is a `<section class="view" data-view="NAME">` inside `index.html`. Only one carries the `active` class at a time; the rest are hidden by CSS.

Routing is hash-based and deep-linkable. Parameters sit inside the hash after a literal `?`, so the whole route travels as one fragment and survives static hosting that doesn't rewrite query strings.

```
#home                 Tools tab: the toolkit's landing
#community            External community tools directory
#mu                   Military Units of Ireland (no player given)
#mu?u=<username>      Military Units of that player's country
#mu?filter=open       MU tool with the "Has slots" filter applied
#advisor              Migration Advisor, empty
#advisor?u=toie       Migration Advisor pre-loaded for a user
#clockin?u=toie       Managers pre-loaded for a user
#lend-token           Lend the tools an API token (linked from the footer, not a tab)
```

`view-router.js` parses the hash into `{ view, params }`, toggles the right section active, shows or hides the tab bar and back link, and calls the tool's `activate(params)`.

Two things to know about the router:

1. `activate(params)` runs **every time** a view becomes active, not just the first time. Tools must be idempotent. For example, MU loads again only when the player (`?u=`) changes, and the advisor only re-runs if the `?u=` value changed. This is what lets a hash edit from `#advisor` to `#advisor?u=toie` pick up the new parameter without a full reload.
2. A tool hosted by the Tools tab is registered in `js/toolkit.js` (see [Adding a new tool](#adding-a-new-tool)). To register a view with a page of its own you add it to the `tools` map in `view-router.js`. Landing pages (`home`, `community`) go in the `LANDING` set so they show the tab bar instead of the back link.

### The tool pattern

Every tool is an IIFE assigned to a global, returning an object with an `activate` method. That global is what `view-router.js` references.

```js
const MyTool = (() => {
  // grab DOM nodes, wire up event listeners, define the pipeline
  return {
    activate(params) {
      // called whenever this view opens; must be idempotent
    }
  };
})();
```

Tools share state only through the URL and through helpers in `shared.js`. A few also call a function another tool returns beside `activate`: the dashboard's cards do, and Top products and the Fighting Build Optimiser read the tool history through `EmployeeTrainingTool`.

### shared.js (read this first)

`shared.js` is the contract every tool relies on. The important pieces:

**Constants**

```js
API_BASE         = 'https://warera-proxy.0x5ca1ab1e.workers.dev/trpc'
GAME_BASE        = 'https://app.warera.io'
IRELAND_COUNTRY_ID = '6813b6d446e731854c7ac7fe'  // a blank username box (MUs, Donation Draw); Battle Orders
ALLIANCE_ID      = '6a935ce802f2f04bc1213e54'    // The Emerald Accord
ALLIANCE_NAME    = 'The Emerald Accord'
```

**`trpc(endpoint, inputOrInputs, { batch, retry, timeoutMs, fresh })`** is the only way to call the game API. It builds the proxied URL, unwraps the tRPC response shape, and optionally retries transient errors. With `batch: true`, pass an array of inputs for the same endpoint; the result uses `Promise.allSettled`'s shape. `fresh: true` bypasses the resolved-value cache. Always use `trpc` rather than calling `fetch` against the live API directly.

**`trpcMany(endpoint, inputs, { maxChunk, concurrency, retry, timeoutMs, fresh, onProgress })`** is the bulk form, and the one to reach for whenever a tool needs the same procedure for a list of IDs. It packs `inputs` into batches by URL size, sends four batches at a time, and resolves to one flat `Promise.allSettled`-shaped array in input order. Failure is per item, so a bad chunk can't sink the sweep, and `onProgress(done, total)` drives the step counters. Retryable failures are re-sent as a batch of *just the failures*, so one bad item in a chunk of 100 costs one small repair request rather than re-pulling all 100. **`trpcManyValues(endpoint, inputs, { fallback, ... })`** is the same thing unwrapped to plain values, with `fallback` (default `null`) in place of anything that failed — that's the one most call sites want.

Reach for these instead of hand-rolling a concurrency pool over scalar `trpc` calls: a 600-citizen roster sweep is 6 requests instead of 600, which is the difference between finishing and tripping the rate limit. Batches are sized **by URL length**, not by a fixed count, because everything rides in the URL and the Worker runtime rejects a URL over 16 KB with a bare `500` (measured against the live proxy: 15,726 chars → `200`, 16,058 → `500`). The budget is 12,000, keeping ~25% clear of that cliff. Packing by bytes is what lets cheap calls ride in big batches — the budget buys ~290 `user.getUserLite` inputs but only ~75 `transaction.getPaginatedTransactions` inputs, and a fixed count would have to be sized for the worst shape.

`maxChunk` (100) is a backstop, not the sizing rule: response size and blast radius also scale with batch size — 75 batched transaction inputs return ~1.7 MB, and a batch that fails outright takes every input in it down. Both defaults are verified live at the sizes the packer actually emits (100 × `getUserLite` = 8,256 chars, 457 KB, `200`; 75 × `getPaginatedTransactions` = 11,981 chars, 1.7 MB, `200`).

Mixed-endpoint batching isn't supported; a `Promise.all` over several different procedures stays as it is.

**Rate limits and retries.** The game API allows **500 requests per minute per API token**, and the Worker spreads every visitor's requests over its pool of tokens (its own, plus those players lend on `#lend-token`) — so the budget is shared, not per user. It advertises this on every response (`ratelimit-policy: 500;w=60`, `ratelimit-remaining`, `ratelimit-reset`) and answers `429` with `Retry-After` once exhausted. Batching is what keeps tools inside it: **a batch counts as one request no matter how many inputs it carries** (measured — a 100-input batch decrements `ratelimit-remaining` by exactly 1), so a roster sweep costs 6 requests instead of 600.

`isTransientError` treats `429` and `5xx`/timeouts as retryable and `404`/`400` as permanent, so a missing user never costs a wasted retry. A retry waits as long as `Retry-After` asks rather than a fixed backoff, which matters because the wait can be nearly a full window: burn the quota at the *start* of one and the API asks for 59s. `TRPC_RETRY_MAX_WAIT_MS` is therefore 65s — deliberately larger than feels comfortable, because a tighter cap silently defeats the retry (at 30s, a rate-limited 100-user fetch returned 100 nulls without retrying once). Waits are announced through `setRateLimitHandler`, so a tool can say "waiting 38s" instead of looking hung.

This depends on the Worker's `Access-Control-Expose-Headers` — the rate-limit headers reach the browser but stay invisible to `fetch()` unless they're listed there. Drop that and the tools still retry, just blind, on a fixed fallback wait.

**Caching.** The dashboard and the Tools tab share an in-memory cache in the current tab. The router keeps it active when you switch between them. Leaving both clears it. Load requests a fresh read even for the same player. Refresh controls can also bypass individual cached values with `fresh: true`. Recording a training choice invalidates the affected company's data and the player's profile. The live checks for the result always request fresh data.

| Data | Reuse for |
| --- | --- |
| Game configuration | 1 hour |
| Countries and regions | 15 minutes |
| Military units and wealth history | 5 minutes |
| Profiles, companies and production stats | 2 minutes |
| Employees, managers and other lookups | 90 seconds |
| Market prices, public sales samples and wage statistics | 1 minute |

Personal transactions and the live game clock skip the cache. These lifetimes apply when reading data. They do not reset an open tool's results or edits on a timer.

Identical concurrent calls share one promise. Successful batch items share keys with scalar calls, so `trpcMany` only requests missing or expired inputs. Failed items are retried on the next lookup. The cache holds up to `TRPC_CACHE_MAX_ENTRIES` items.

**`checkAlliance(user)`** is the alliance gate. It resolves to `{ countryId, country }`, the player's home country (`country` is the `country.getCountryById` record), and throws unless that country is a member of The Emerald Accord (`ALLIANCE_ID`). A suspended member counts as outside. `allianceMembers()` reads the members live with `alliance.getById`, once per page load, so a country that joins or leaves needs no code change. `?bypass=1` skips the membership check and still returns the player's own country. A player with no country passes as `{ countryId: null, country: null }` without a request, and if the alliance lookup fails the player is let through with a console warning. Tools call it right after resolving a username, before any expensive loading, and scope their data to the country it returns, never to the whole alliance.

**`resolveHomeCountry(username, { task })`** is the gate for the tools that also run with no username (Military Units, the Donation Draw): a blank name gives Ireland (`IRELAND_HOME`, no request), any other is looked up and passed through `checkAlliance`, and a country whose name can't be loaded is an error rather than an unnamed list.

**`homeCountryName(home)`** names that country ("your country" when it is unknown), and **`theCountry(name)`** puts it mid-sentence: "players from the United States", "citizens of Ireland".

**`makeSteps(rootEl, titles)`** returns `{ setStep, reset, markActiveAsError, fadeOut, hide }` for driving the multi-step loading panel (the spinner-and-checkmark list you see while a tool works). `titles` are the steps' names, and `rootEl` is an empty `.steps` block inside the view.

The panel also reports rate-limit waits on its own. `reset()` claims the global rate-limit handler and `fadeOut()`/`hide()` release it, so when the API rate-limits a request the panel grows a transient amber step — "Rate limited by the game API", counting down — and removes it when the wait ends. No tool's markup contains that step. Its state is `waiting`, deliberately not `active`, so `markActiveAsError` still targets the real step underneath. Tools without a step panel (dashboard, roster) wire `setRateLimitHandler` to their status line instead; anything that does neither falls back to a `console.warn`.

**`makeStatus(el)`** returns a `setStatus(text, isError)` function for the single-line status message under a tool header.

**Formatting helpers:** `escapeHtml`, `fmtNum`, `fmt`, `flag`, `formatDuration`, `formatDate`. Figures, dates and times in text go through `Figures` (`num`, `day`, `time`, `moment`), never `toFixed` or `toLocaleString`. Always run any user-supplied or API string through `escapeHtml` before putting it in `innerHTML`.

**`isTransientError(err)`** classifies retryable failures (HTTP 502/503/504, timeouts, network errors). Use it to decide between a friendly "try again in a moment" message and a hard error.

### Username resolution

Several tools need to turn a typed username into a user ID. The game's `search.searchAnything` is fuzzy and relevance-ranked, so the first result is not guaranteed to be an exact match. The shared pattern, used in Advisor and Managers, is:

1. Search for the text.
2. Fetch lite profiles for the top results.
3. Keep the one whose username matches exactly, case-insensitive.
4. Never silently fall back to the top hit. If nothing matches, tell the user what came back.

If you write a tool that resolves usernames, copy this behaviour. Falling back to an unverified result causes "wrong user" bugs during API hiccups.

## The tools

Each tool is described below: what it does, the selection or computation rules that matter, and the gotchas worth knowing before you touch it. The encrypted one, Battle Orders, is covered under Access control below.

### Military Units (`mu.js`)

Lists the MUs of the player's country: of its nationality, owned by one of its citizens, with a majority of its citizens. A player's name (`#mu?u=`, or the Tools tab's loaded name) goes through the alliance gate and shows that player's country; with no name it shows Ireland's.

Three checks decide whether an MU appears: the owner is currently a citizen (founders who migrated away are dropped); the MU's own country, if it exposes one, is the home country (MUs with no country field skip this check rather than being dropped, so missing data doesn't wipe the list); and at least half the members are citizens. There's also a hardcoded `EXCLUDED_MU_IDS` blacklist for manual removals.

Each member gets an eco / war / mixed tag based on how they've spent skill points. `skillBuild` in `shared.js` reads each skill's `level` (points spent), not `value` (the derived stat), because allocation is what reveals playstyle. The `BUILD_` constants beside it hold the buckets, how skewed an allocation must be to count as pure, and how few points get no tag, for players who've barely started.

Capacity is `dormitories * 5`. MUs with no dormitory data have unknown capacity and show only under the "All" filter, never "Has slots" or "Full".

### Company Migration Advisor (`advisor.js`)

Rebuilt for v0.27. For each of a user's companies, says whether it sits in a core region of the player's own country, and if not, what moving home is worth.

v0.27 left only two location effects: a +5% employee output bonus in a core region, and the controlling country's income tax, which is charged on employee wages and costs employees tax² ÷ 60 happiness, to the hundredth (4.82 at 17%; the game's `taxPenaltyDivisor`, since v0.28.3, before which it was 1 per percent). Each happiness point is worth 1% output. A region is core for a company when it was its owner's country's from the start (`region.initialCountry`), whoever holds it now. Each company is **home** (a core region of the home country), **not core** (held by the home country but not core, e.g. Northern Ireland for Ireland) or **abroad**.

Abroad cards compare "employee output from location" (core bonus minus the tax's happiness cost) here and in the home country, and say so plainly when staying abroad is better. They estimate the wage tax sent abroad as the last 7 days of `work.getStatsByCompany` `wage` × the country's `taxes.income`. A move costs 5 concrete, or nothing while `company.freeMoves ≥ 1` (a one-off v0.27 grant). Don't use `company.getProductionBonus`: it still returns only the dead deposit bonus.

`AdvisorTool.loadPlacements(userId)` is also what the dashboard's Migration card calls.

### Managers (`clockin.js`)

Ranks hires, pay cuts, replacements, contract endings and moves by estimated daily profit gain. Each is compared with the current contracts, so overlapping alternatives should be considered separately. Pricing uses recent trade margins, the production added per Management point and the market wage band. Citizenship has no effect on these recommendations.

The Companies tab lists each active company and its current manager using `manager.getByCompanyId`, with vacancies shown explicitly. Active/Inactive comes from the manager's `isInactive` flag. Cards show hourly pay, the production bonus, unpaid hours, and the profile's latest login and manager care timestamps. Missing profile data is shown as Unknown; failed company or manager lookups stop the run rather than imply vacancies.

The inactive filter uses the game's status. Sorting uses last login, with unknown timestamps last. Payroll is the sum of current hourly wages across all listed contracts multiplied by 3, 6 or 24 hours, assuming contracts and rates stay unchanged. It excludes inactive managers and flags unknown wages.

This replaces the removed player-worker roster and wage timeline. Hourly payments do not indicate attendance, and the API exposes no manager check-in history. The existing `#clockin?u=toie` route, alliance gate and bypass parameter remain supported.

### Loot Advisor (`loot-core.js`, `loot.js`)

Compares selling scraps with crafting gear and selling that, and selling cases with opening them. It reads no player data: scraps are compared per scrap, with no amount, and the case counts are typed. The page shows bars, tiles and a roll map (one square per roll, filled when it is worth listing) in place of prose; the rules sit behind its help button.

A craft costs 6 / 18 / 54 / 162 / 486 / 1,458 scraps and 1 / 2 / 4 / 8 / 16 / 32 steel by rarity (the client's item table; not in `gameConfig`). Craft Random gives the rarity's weapon 30% of the time (`loot.weaponChancePercent`) and each armour piece 14%; choosing the item doubles the steel. Each stat is drawn evenly from the item's `dynamicStats` range. A full-condition item dismantles for every scrap it cost, so a weak roll loses only its steel.

A roll's price comes from the item's `itemMarket` transactions (full condition, quantity 1) of the last 24 hours, or its newest 50 when it sold fewer; up to 300 are read. It is the median of that exact roll from three sales, otherwise of the five nearest sales, then made monotone so a better roll is never cheaper. Scraps are valued at the highest buy order, steel at the lowest sell order; both can be typed over.

Each option (a rarity, at random or as one chosen item) gets a sell line. With rerolling it solves `E[max(price - line, 0)] = steel cost`: rolls above it are listed, the others dismantled and crafted again, and a scrap is worth `line / scraps`. When that falls below the scrap price, or with rerolling off, the line is the scraps' own sale value. The page ranks each rarity's best craft against selling, per scrap, with what one craft needs and gains, so the player picks what to save up for. Each craft also shows how fast its rolls sell: the market's sales a day of the items it lists, weighted by how often each is listed. Crafts worth within 1% of each other pay the same as far as a day's prices can tell, so a rarity's near-ties are shown together (a rarity's row opens its items under it: each one's chance in a random craft, what it pays when chosen, and its roll map, which sells a roll from what its scraps are worth in the best craft, whether the item was crafted or came out of a case) and the best craft is the fastest-selling of those within 1% of the most money. The figures are averages; an item priced on sales older than a day is tagged.

A Case (`case1`) or Elite Case (`case2`) opens into one gear item. Its rarity comes from the client's loot table, cumulative percent from mythic down: Case 0.01 / 0.05 / 0.9 / 8 / 38 / 100, Elite Case 0.5 / 3 / 18 / 50 / 100 (no commons). The item and its roll follow Craft Random; the `openCase` transaction log agrees (4,000 openings of each, weapons 30%). A drop is treated like any item held, crafted or not: it is sold when it sells for at least what its scraps are worth, at the best craft's worth per scrap or the scrap price when no craft beats that, and dismantled otherwise. No margin is added: the roll maps show the prices, and the player judges what is worth the trouble of selling. A case sells at the highest buy order, which can be typed over; when buying at the lowest sell order to open pays, the tool says so (order-book trades carry no market tax; it is charged on the item market only).

A switch turns the page from loot held to buying in. Every way to buy in is ranked by its return on everything spent: the scraps for each rarity's crafts, or a case to open, at the lowest sell order (which can be typed over), and the steel, with the re-crafts of weak rolls. What comes out is sold as it is for loot held, and a craft's row opens the same roll maps.


### Battle Loot Finder (`battle-loot-core.js`, `battle-loot.js`)

Lists the battles open to everyone with the damage it takes to hold an item of each loot pool, the soonest to pay out first. It runs for a named player (`#battle-loot?u=toie`), is held to the alliance like the other personal tools (`checkAlliance`, lifted by `bypass=1`), and counts the damage that player already dealt.

A round's pool gains one gear item per 200,000 damage dealt in the round, both sides together (`loot.damagePerLootItem`), and the battle's pool one per 500,000 damage over the whole battle (`loot.battleLootDamagePerLootItem`). The merged damage ranking holds the items, the most valuable at rank 1: `battleRanking.getRanking` (`dataType: 'damage'`, `type: 'user'`, `side: 'merged'`) returns each rank's `lootItem`. The round's items are paid at round end, the battle's at battle end. A pool with more items than fighters gives every fighter one.

The damage an item takes is one more than its holder's, less what the player already dealt; a tie leaves the holder ahead. When it takes less, the figure is instead the damage that drops the pool's next item, for a pool with nobody ranked there. The game draws the ranking up about once a minute while `battle.getBattles` totals are live, so an item dropped since then counts without a name. Rankings are read 100 rows at a time, up to 2,000 ranks. When a pool's last holder is past that, passing the lowest fighter read still takes an item for certain, so the figure is that damage, marked "≤" (at most).

An item is worth its roll's recent sale price (the Loot Advisor's price grid, from one page of `itemMarket` transactions per item, re-read after 15 minutes) or the scraps it dismantles for at the highest scrap buy order, whichever is more. A round ends at `battle.pointsToWinRound` (300). Ticks are two minutes apart (measured, not in `gameConfig`) and each gives `battle.tickPoints` by the round's combined points to the side that has dealt more damage in the round: in two captures 23 minutes apart, every one of 21 open rounds gave all its ticks to the side ahead on round damage, and the points changed hands where the damage lead did. So a round is expected to end when the damage leader has taken the ticks it needs, which holds while it stays ahead; two such predictions checked against the game were right to the minute. A battle ends when a side has `battle.roundsToWin` (2) rounds, so its pool pays with the current round only when that round's winner then has them; otherwise another round follows, which takes at least 184 ticks (6 h 8 min). Tournament battles are left out: only the two teams' members fight in them.

"Pays within" (15 minutes to any time, 30 minutes by default) keeps to the pools expected to pay out that soon: a battle with one heads the board.

The page shows this in two parts, with the rules behind the help button. A board lists every battle, one row each, with the player's damage under the name of a battle they fought in and each pool's figure set to one width so the items line up, and the heading of a pool's column puts the battles in the order of that pool's damage instead of the time (least first; a pool the player holds an item in comes last), within each group: those with a pool inside the time chosen first, soonest to pay on top, the others under "Later" with a check-back time, the moment their first pool comes within the time chosen. A row opens to each side's points and rounds won, and to each pool as a shelf: its items cheapest first, each with its name and rolls over the damage it takes (`BattleLootCore.shelf`: the way in, then each item worth at least a quarter more than the one before, the margin widened until they fit one row of the pool's width, six at most; two rows on a narrow screen). The two pools share their rows, so their heads and the feet of their shelves line up, and a shelf wraps rather than scrolls. A map, folded by default, has its fold as a card (on a narrow screen the map is drawn lower, with fewer time marks, flags only on the pools about to pay, and arrows under it that step through the pools): its name, how many pools it holds and how many pay within the time chosen, and the map itself in small (every pool as a dot on the same two scales, the time chosen shaded) while it is shut. Open, it plots every pool by the time until it pays (square-root scale to six hours, then a strip for the pools that pay later, spread sideways) and the damage its cheapest item takes (log scale), with the time chosen shaded. No two points share a spot: one that would land on another steps aside. The point under the mouse or the keyboard is read out on a line under the map and shows its flags; the Tab key lands on the map once and the left and right arrow keys step along the points, soonest to pay first. A click or Enter opens the battle's row; a tap reads the point out first and opens the row on the second. Explanations that used to sit in hover titles open in one bubble on a tap, the mouse or the keyboard, except inside a row's heading, where a tap opens the row.

The rankings are read only as far down as each pool's items go, so the player's own row is looked for separately. `battleLootSummary.getByBattleAndUser` gives their damage in each battle as the game has it (one batched call for all battles). Where a ranking with pages unread has no row of theirs, the tool reads the pages their damage falls in, jumping there with a cursor of its own making (the game's cursors name the last row's rank and id): two pages where their damage is known, which is the battle's ranking and a round that holds all of it. A later round is placed by the summary's dates against the round's start: first written after it, all their damage is this round's; last written before it, none is and the round's ranking isn't searched; otherwise the share is unknown and six pages are read from their battle damage down; when their row isn't there, the round's figures are given as at most. A ranking more than that many pages past the rows read is sampled first, one row at the top of each page. A row not found leaves the damage alone to stand for the player, with no rank (`poolOf`'s `own`). The summary is live while the rankings are redrawn about once a minute, so the two can differ: damage dealt since the rankings were drawn up is added to the player's damage in both pools (a hit that new is this round's), and their rank and item are then worked out from that damage against the rows read instead of being read off their own row. Where the named player already dealt damage, the board says so (`BattleLootCore.standing`): a battle they fought in shows their damage under its name, a pool they hold an item in reads "✓ yours" with their rank, and one they don't reads how much more to deal. The open row adds their damage and rank in each pool, a bar towards the cheapest item, and for a holder how far behind them the first fighter without an item is. A player ranked past the rows read in a pool counts as not having fought there. Countdowns are redrawn every 20 seconds. While the tool is on screen it reads the battles again, without the steps panel, when a check-back time comes and every 110 seconds while a counted pool pays within 10 minutes.

The URL carries what is on screen beside the player, so the address links to it: `within=` (the time chosen: 15, 30, 60, 180 or `any`), `map=1` (the map open), `sort=` (`round` or `battle`, the pool whose damage orders the board) and one `b=` per battle whose row is open, by its id (`#battle-loot?u=Name&within=30&b=…`). What a link carries is taken over what the browser kept, and a link that carries any of these is taken whole: what it leaves out is as the page starts (time order, the map shut, no row open); the first battle it names is scrolled to, and one that is over is said to be. "Copy link" in an opened row copies a link to that battle alone, without the player, so whoever follows it sees the battle under their own name.

### Gear Softcap Advisor (`softcap.js`)

Finds the cheapest armor and dodge gear that still reaches the same effective percentage, so players stop paying for stat points that round away.

Armor and Dodge are the only two skills with a soft cap - every other skill has `softCap: null` in `gameConfig`, so the tool covers exactly three slots: chest and pants (armor) and boots (dodge). The game converts raw points with `effective% = round(100 * total / (total + softCap))`, where `total` is the skill contribution plus the gear contribution and `softCap` is 40 for both. Skill levels are integers, equipment rolls an integer inside its rarity's `dynamicStats` range, and the result is rounded, so effective% is a step function: consecutive totals collapse into bands and everything above a band's floor is wasted. With dodge maxed, boots rolled at 52, 53, 54 and 55 all give 70%.

Nothing is hardcoded. The soft caps, the skill level tables and every equipment tier's stat range are read from `gameConfig.getGameConfig` at runtime, so a balance patch flows through without a code change.

A roll is priced by the Loot Advisor's rules (`LootCore.priceGrid`), on up to 100 sales of each item where that tool reads 300, so the two can still differ by a percent or two. Of two sets that cost the same, the one with more points is advised.

The skill dropdown recalculates the bands as if the player had that skill level. Assuming skills can't be respecced, bands entirely below the skill contribution are filtered out of both the target list and the band table.

One limitation, stated in the tool's how-to: `totalAfterSoftCap` is the only value the API exposes and the only one the game client consumes, but combat is resolved server-side. If the server rolled against an unrounded value, the bottom of a band would be marginally worse than the top.

### Donation Draw (`donation-draw.js`)

Aggregates money donated to the player's country over an exact, shareable date-time period and selects uniformly from unique donors who are its current citizens and meet the operator's aggregate minimum. It has its own username box, so it opens on its own page from the Tools tab rather than inside it: a typed name goes through the alliance gate and draws for that player's country, and a blank box draws for Ireland. Periods are half-open (`start <= createdAt < end`), limited to a 31-day lookback, and default to the previous seven days with a ₿1 minimum. Donation totals and counts never weight the draw: each eligible user has one entry.

Donation transaction field names are counterintuitive and were verified against the game UI. For `transactionType: 'donation'`, `buyerId` is the user who donated and `sellerCountryId` is the country that received it. Do not reverse this mapping based on the trade-oriented buyer/seller names. Non-money, non-positive, item-only, userless, other-country, and other transaction records are excluded; unexpected donation-shaped records are surfaced as warnings.

The tool incrementally caches only the required public transaction fields in versioned `localStorage`, one cache per country, deduplicated by transaction ID and evicted after 31 days. It still fetches the newest API page every time it opens or refreshes. Current citizenship is reloaded separately and revalidated before the first roll or after it becomes stale; unresolved profiles and incomplete pagination disable selection rather than silently shrinking the pool.

Winner history is also versioned in `localStorage` and keyed by the country and the exact normalized start, end, and minimum. Ireland keeps its original `ireland-donation-draw:*` keys, so its history carried over; other countries use `donation-draw:<countryId>:*`. Winners cannot repeat for that filter set until the operator explicitly resets the draw. Search, sorting, row expansion, and the ineligible-donor toggle affect only the audit table, never the random pool. Selection uses `crypto.getRandomValues()` with rejection sampling rather than `Math.random()`.

### Battle Orders (`battle-orders.js`)

Password-encrypted (see Access control). Battle Orders is an MoD-facing live battle tracker with MU order compliance. Its gate code is public; the tool logic lives inside the encrypted payload.

### Fighting Build Optimiser (`fighting-build.js`)

Work in progress, one of the Combat tools. Loads a player into one frozen input snapshot (`fighting-snapshot.js`, the only part that fetches; every price records its fetch time, trade date, tax basis and source) and searches builds with `fighting-search.js`, which writes each one as a row of numbers (`fighting-numbers.js`) to try hundreds of thousands a second: skill allocations within the real ordinary budget (mastery fixed), priced equipment targets, food, ammunition, company setups and pilled strategies (a buff loadout with a debuff companion, averaged over the 23.5 h pill schedule). Each build is evaluated by the rules of the pure `fighting-core.js`: daily damage, daily fighting cost, cost per 1,000 damage, the equipment purchase price, and a daily ledger of toggleable income streams giving the daily balance, with provisional-assumption labels. The page shows four role picks (the saver earns the most a day, loot included; the self-funding, moderate and full spenders deal the most damage within their daily loss), charts of the four-figure frontier against daily balance and purchase price, frontier browsing and the selected build's details. The search is deterministic for a snapshot, seed and depth; the page runs it in slices for about two seconds, "Search longer" adds about half a minute, and Stop keeps completed rounds. A switch above the builds keeps the player's skills (every skill locked at its level) or spends the points anew (none locked), with what a reset costs and when it is allowed; attacks a day, with all the health and hunger used, stand beside your own build's. Skill and company locks, an optional soft equipment budget, a data-age chip that reloads the full snapshot, and saved snapshots (`fighting-store.js`, exportable as JSON; each keeps only its build and is valued afresh with the page's loaded market prices and settings) round it out. Company income comes from the NPC employee and manager models (`employee-core.js`, `manager-core.js`): output and wages per employee, the owner's and a manager's Management bonus, the manager job and the owner's own work. Products and their inputs are priced at the volume-weighted average of their latest trades over the past day (`EmployeeCore.tradePrice`), as in Employee Training.

“Your build” keeps the player's skills, equipped gear and ammunition in the phase observed at import. During a pill debuff it estimates the buff set from priced rolls of equal or higher rarity in each slot. Otherwise it treats the equipped set as the main one and caps each debuff slot at the matching item's rarity. It tries food in both phases and compatible ammunition for the estimated set, with up to two passes over the slots. It favours the most damage found within the daily loss allowance, falling back to the smallest loss found. Applying edits saves them in this browser. Starting again from current skills and gear restores automatic suggestions.

For equipped, edited and saved builds, an exact roll uses its median full-condition sale price. With no exact match, an entered price takes priority. Otherwise the closest sold roll of the same item supplies the price and durability while the build keeps its actual stats. The distance is the sum of squared stat differences scaled by each stat's range. Ties favour more sales. Without sales or an entered price, costs stay unknown.

The latest search is saved in IndexedDB (`fb-search-progress`), separate from saved build snapshots in localStorage. It stores the frozen inputs, settings and each worker's checkpoint: seed, random state, completed rounds, explored IDs and frontier archive. Workers write directly every five seconds and on completion or Stop. The page does the same when workers are unavailable. Calculation caches stay in memory and rebuild after restoration.

Opening the tool restores a matching saved search paused, with its original prices and profile. "Search longer" continues it. Loading a player, changing search settings or refreshing through the data-age chip replaces the saved search. A reload during a search can lose rounds since the last completed save. Incompatible search or model versions and damaged checkpoints are rejected. Storage failures leave the search usable and show a warning.

Only one search is retained per browser origin. Run IDs prevent older tabs and workers from overwriting its checkpoints. Older writes cannot roll a seed back to a smaller depth.

The footer under a finished search lists what it covered and its model, search and input fingerprint. "Download search inputs" saves the frozen snapshot with each seed's completed rounds (`fighting-replay.js`); "Replay a search…" (also offered before a player is loaded) runs each seed to exactly those rounds and confirms the evaluated count and kept builds match the file. A changed fingerprint or a different model or search version is reported before and after replaying, not refused. A replay, and any change made while viewing one, saves nothing in IndexedDB, so the player's own saved search is untouched; "Back to your search" restores it. Builds saved while replaying are marked as shared by the file's player. The file includes that player's profile and staff.

### Wealth tracker (`wealth.js`)

Charts the wealth over time of any citizen of The Emerald Accord's member countries. A scheduled GitHub Action (`wealth_log.py`) reads the members with `alliance.getById` (suspended members left out), lists every one's citizens and snapshots each one's public wealth once a day into `data/wealth/<userId>.json`, fetching the profiles in tRPC batches of 50. The page fetches only the one file for the player being viewed, so it scales to the alliance's citizens. A player with no file yet (a country that just joined, say) sees their live total and a note that the chart starts from their first snapshot. A player who leaves keeps their file. The wealth breakdown (companies, items, money, equipment, weapons) is the same public figure shown on an in-game profile.

### Lend a token (`token-pool.js`, `token-pool-core.js`)

`#lend-token` is where a player adds their own game API token to the Worker's pool, which raises the shared rate limit. It is linked from the footer and from the rate-limit messages, and is not a tab. The page shows who lends (named only if they asked to be), the busiest minute of the day against the pool's limit, and an open seat with the token field. Every number comes from the Worker's `GET /pool`; the routes and what the Worker stores are in [`worker/README.md`](worker/README.md).

- Any token the game accepts is taken, from any player. The owner is optional: the game names one only through the account's employees, so a token from an account with none is lent without a name, and shows like a lender who chose not to be named.

- The token is posted to the Worker and nowhere else: it is not put in `localStorage`, the address or the console, and the field is emptied once the Worker has answered. The browser remembers only the player's id (when the game named them), the token's last four characters and the day it was lent (`warera:lent-token`), to mark their row on a later visit.
- So changing whether the player is named, or swapping tokens, means pasting it again (a lender's Change). War Era limits each account, not each token, so the pool keeps one token per player: a new token from a player the game names takes the place of their old one, and one the game names nobody for joins beside it until the Worker's daily check names its owner and keeps one. There is no removing a token on the page: the player revokes or regenerates it in the game, and it leaves the pool when a request needs it or at the Worker's next daily check.
- The field is a text input masked in CSS rather than a password input, so browsers don't offer to save it.
- A token is only posted to the production Worker or a loopback one. A `?proxy=` naming any other server could otherwise collect tokens from a link to the real site, so there the seat says which server the link names and its form is disabled; the pool is still read through it, which sends nothing secret.
- `token-pool-core.js` holds the rules with no DOM: the wording for each answer the Worker can give, the meter's numbers, and where the player's own row goes when the pool's answer is up to half a minute behind a lend.

### Employee Training (`employee-training.js`, `employee-core.js`)

**Assign tools and employees to companies** compares your spare tools (from your toolbox history) and employee placements across the loaded companies. It accounts for product and coworker traits, happiness, saved specialization, Creature of Habit and tool expiry, then lists the recommended moves, swaps and equipment with the reasons for each. Companies it cannot reproduce exactly are left unchanged and out of the totals.

Which training card to keep. Loading a username reads every employee of the player's companies through the company employee endpoints (`employee.getCompanyEmployees`, `getCompanyEstimate`), shows a workforce summary with profit at today's prices, ranks where the next 10 energy is best spent (training each employee or hiring into a company with a free slot), compares typed-in candidates (hire, reroll or wait), ranks who is worth keeping against the best of a fresh candidate set (fire, replace or keep, with the bar a candidate must beat), and fills a calculator that ranks an exact hand for one employee. A hand an employee was dealt but hasn't picked from is read from the API (`pendingTraining.offers`) and listed above the energy ranking, so the player never types it in. Management fills from the account.

## Data layer

All game data comes through one Cloudflare Worker at `warera-proxy.0x5ca1ab1e.workers.dev`. Its source lives in `worker/` — see `worker/README.md` for deploying it. It exposes these routes:

- `/trpc/*` proxies the live War Era tRPC API at `api2.warera.io`, injecting the game API token.
- `/healthz` reports whether the game API token is configured.

The old Worker also carried a `/monitored-update` route for a wealth-monitor watch-list. Nothing called it and no workflow received it, so it was not carried over.

The Worker holds the game API token as a secret. The browser never sees it. The whole site otherwise runs client-side and stores nothing about users.

Endpoints currently in use, for reference:

```
search.searchAnything
user.getUserLite, user.getById (+ fallbacks), user.getUsersByCountry
company.getCompanies, company.getById
transaction.getPaginatedTransactions
alliance.getById
mu.getManyPaginated
region.getRegionsObject
country.getCountryById, country.getAllCountries
gameConfig.getGameConfig
itemTrading.getPrices
```

## Access control

There are two separate mechanisms. Don't confuse them.

**Alliance gate.** Every tool that takes a username calls `checkAlliance` (see shared.js above) and turns away players outside The Emerald Accord, as do the browser extension's in-game tools. Nothing proves the typed name is the visitor's own. That is accepted, because an outsider can only look up alliance members' data. Append `?bypass=1` to the hash for admin or debugging; `writeHash` keeps it when a tool rewrites its route. Military Units and the Donation Draw also run with no username, for Ireland.

**Password-encrypted tools.** Battle Orders (`#battle-orders`, MoD) ships its entire tool (CSS, HTML, JS) as an AES-encrypted blob in the source. The page is useless without the password, so the sensitive logic never reaches an unauthorised browser in readable form.

### How the encrypted tool works

- Blob format: base64 of `salt(16) || iv(12) || AES-GCM-256 ciphertext`.
- Key derivation: PBKDF2-SHA-256, 200000 iterations.
- On correct password, the gate decrypts the blob and injects it as a `<script>` tag, which mounts the real tool.
- The blob lives in the `BO_ENCRYPTED_PAYLOAD` constant at the top of the gate file.

To set up or rotate a password: encrypt the tool's payload file with the standalone `encrypt.html` generator (it is payload-agnostic), then paste the resulting base64 string as the constant value.

The gate code itself (`battle-orders.js`) is plain and public. Only the payload is secret.

## Styling conventions

`styles.css` defines the dark theme through CSS custom properties in `:root` (`--bg`, `--panel`, `--accent`, `--warn`, `--danger`, `--link`, `--muted`, `--text`, `--border`, and a few more). Use these variables. Don't hardcode colours. Add a new variable only when the existing palette genuinely can't express what you need.

Other rules:

- **Scope every tool's classes with a prefix** (`clockin-`, `dp-`, and so on) so styles can't collide across tools sharing one stylesheet.
- **Reuse shared components** where they exist: `.steps` for loading, `.status` for the status line, `sectionHelp` for explanations, `.icon-box` for item icons.
- **Mobile breakpoints** are at 720px, 640px, 600px, and 380px. Keep each tool's responsive overrides together so the file stays scannable.

## Adding a new tool

The process is build-standalone, then merge, and design must survive the merge.

**1. Build it standalone.** Make a throwaway page with its own HTML, CSS, and JS and get the tool fully working in isolation. This keeps experiments out of the main site until they're ready.

**2. Merge it in.** Five steps, in order:

1. Add a `<section class="view" data-view="yourtool">` to `index.html`.
2. Register it in `js/toolkit.js`: its name in `TOOLS` (and `USERNAME_DRIVEN` if it needs a player), its global in `MODULES`, and its title, text and category in `TOOL_INFO`, which its card is drawn from.
3. Fold its CSS into `styles.css`, renaming classes to a unique prefix and swapping any hardcoded colours for the theme variables.
4. Add `js/yourtool.js` following the IIFE-plus-`activate` pattern. Use `trpc`, `makeSteps`, `makeStatus`, `escapeHtml`, and `checkAlliance` from `shared.js` rather than reinventing them.
5. Add its `<script>` tag in `index.html` among the tools' (see the load order above): `type="text/plain"`, its view in `data-views`, there and on the tags of the scripts it uses, and a `?v=` tag like the others (any value: the deploy stamps it from the file's contents).

**3. Preserve the look.** A merged tool should be indistinguishable in style from the existing ones. Same loading panel, same status line, same card and disclosure patterns, same spacing. If it looks like a different site, the merge isn't finished.

## Credit

By toie. Live data via the [War Era API](https://api2.warera.io/docs/).
