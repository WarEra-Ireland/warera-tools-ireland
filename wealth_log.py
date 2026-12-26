#!/usr/bin/env python3
"""
wealth_log.py

Wealth tracker for the Wealth Monitor tool (the #wealth tab on
we.hawtre.net). Snapshots the wealth of EVERY citizen of The Emerald
Accord's member countries each run.

MEMBERS — read live from alliance.getById, so a country that joins or leaves
needs no code change. Only the alliance ID is hardcoded. A suspended member
counts as outside the alliance, the same rule as the site's alliance gate
(checkAlliance). A player's history starts on the first run that includes them;
a player who leaves keeps their file, it just stops growing.

STORAGE — per-user files, daily resolution:
  Each citizen gets data/wealth/<userId>.json:
    { "userId", "username", "snapshots": [ {t, total, companies, items,
      money, equipments, weapons}, ... ] }
  The page fetches only the one file for the player being viewed, so this
  scales to hundreds of citizens without a giant download.

  We keep ONE snapshot per UTC day per user (the latest reading wins). The
  chart only ever buckets by day/week/month and the page reads the live
  "now" value client-side, so finer-than-daily history would never be shown.
  Running more often than daily just refreshes the current day's point.

The wealth breakdown is PUBLIC: user.getUserById returns
  stats.wealth = { companies, items, money, equipments, weapons, total }
the exact figures the in-game profile shows under WEALTH.

LOAD: the profiles go out as tRPC batches of BATCH_SIZE. The game API's rate
limit (500 requests a minute per key, pooled by the proxy) counts a batch as
one request, so a run costs a few dozen requests whatever the alliance's
size.

Run:
  python wealth_log.py            # snapshot and write data/wealth/
  python wealth_log.py --dry-run  # fetch everything, list it, write nothing
"""

import http.client
import json
import sys
import threading
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

PROXY_BASE         = "https://warera-proxy.0x5ca1ab1e.workers.dev/trpc"
ORIGIN             = "https://we.hawtre.net"
ALLIANCE_ID        = "6a935ce802f2f04bc1213e54"   # The Emerald Accord
ROOT               = Path(__file__).parent
WEALTH_DIR         = ROOT / "data" / "wealth"
HTTP_TIMEOUT       = 30
MAX_RETRIES        = 3
RETRY_BACKOFF      = 4      # seconds * attempt
USER_AGENT         = "warera-wealth-log/3.0"
RETENTION_DAYS     = 365
WORKERS            = 4      # concurrent batch requests
BATCH_SIZE         = 50     # getUserById inputs per batch request
PAGE_LIMIT         = 100

WEALTH_KEYS = ("total", "companies", "items", "money", "equipments", "weapons")

_requests = 0
_requests_lock = threading.Lock()


def log(msg):
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)


def http_get_json(url):
    global _requests
    last_err = None
    for attempt in range(1, MAX_RETRIES + 1):
        with _requests_lock:
            _requests += 1
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": USER_AGENT,
                "Origin": ORIGIN,
                "Accept": "application/json",
            })
            with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as r:
                return json.loads(r.read().decode("utf-8"))
        except (OSError, http.client.HTTPException, ValueError) as e:
            # No connection, one dropped before or during the answer, an error
            # status, a timeout, or an answer that isn't JSON.
            last_err = e
            if attempt < MAX_RETRIES:
                time.sleep(RETRY_BACKOFF * attempt)
    raise RuntimeError(f"GET failed after {MAX_RETRIES} attempts: {last_err}")


def trpc(method, payload):
    inp = urllib.parse.quote(json.dumps(payload, separators=(",", ":")))
    return (http_get_json(f"{PROXY_BASE}/{method}?input={inp}") or {}).get("result", {}).get("data")


def trpc_batch(method, payloads):
    """One batched GET for many inputs of one procedure → list of data (None per failed item).

    Raises RuntimeError when the answer isn't a list, so the caller logs the
    whole batch as failed rather than reading it as players with no data.
    """
    names = ",".join([method] * len(payloads))
    inp = urllib.parse.quote(json.dumps({str(i): p for i, p in enumerate(payloads)}, separators=(",", ":")))
    res = http_get_json(f"{PROXY_BASE}/{names}?batch=1&input={inp}")
    if not isinstance(res, list):
        raise RuntimeError(f"answer was not a list: {json.dumps(res)[:200]}")
    return [(item.get("result") or {}).get("data") if isinstance(item, dict) else None
            for item in res] + [None] * (len(payloads) - len(res))


def fetch_member_countries():
    """The alliance's member country IDs, suspended members left out."""
    alliance = trpc("alliance.getById", {"allianceId": ALLIANCE_ID})
    members = (alliance or {}).get("memberCountries") or []
    return [m["country"] for m in members
            if isinstance(m, dict) and m.get("country") and not m.get("suspended")]


def fetch_country_names():
    """{countryId: name}, for the log only; empty if the lookup fails."""
    try:
        countries = trpc("country.getAllCountries", {}) or []
    except RuntimeError:
        return {}
    return {c["_id"]: c.get("name") for c in countries if isinstance(c, dict) and c.get("_id")}


def fetch_citizens(country_id):
    """Paginate user.getUsersByCountry → list of citizen dicts ({_id, username})."""
    items, cursor = [], None
    for _ in range(300):
        inp = {"countryId": country_id, "limit": PAGE_LIMIT}
        if cursor:
            inp["cursor"] = cursor
        page = trpc("user.getUsersByCountry", inp)
        arr = page.get("items") if isinstance(page, dict) else (page if isinstance(page, list) else [])
        items.extend(arr or [])
        nxt = (page.get("nextCursor") or page.get("cursor")) if isinstance(page, dict) else None
        if not nxt or not arr:
            break
        cursor = nxt
    return items


def wealth_of(data):
    """getUserById data → (username, {component: value}) or (username, None) on no data."""
    wealth = (data.get("stats") or {}).get("wealth")
    if not isinstance(wealth, dict):
        return data.get("username"), None
    snap = {}
    for k in WEALTH_KEYS:
        v = wealth.get(k)
        if isinstance(v, (int, float)):
            snap[k] = round(float(v), 2)
    return data.get("username"), (snap if snap.get("total") is not None else None)


def fetch_wealth_many(ids):
    """{uid: (username, snap)} for every ID that came back; failed ones are left out."""
    chunks = [ids[i:i + BATCH_SIZE] for i in range(0, len(ids), BATCH_SIZE)]

    def worker(chunk):
        try:
            datas = trpc_batch("user.getUserById", [{"userId": u} for u in chunk])
        except RuntimeError as e:
            log(f"batch of {len(chunk)} failed: {e}")
            return {}
        return {uid: wealth_of(d) for uid, d in zip(chunk, datas) if isinstance(d, dict)}

    out = {}
    with ThreadPoolExecutor(max_workers=WORKERS) as ex:
        for part in ex.map(worker, chunks):
            out.update(part)
    return out


def upsert(uid, username, snap, now_iso, today, cutoff_iso):
    """Append today's point (or replace today's existing one), prune old.

    False when the player's file can't be read: it is left as it is, since
    writing would replace their whole history with today's point.
    """
    path = WEALTH_DIR / f"{uid}.json"
    rec = {"userId": uid, "username": username, "snapshots": []}
    if path.exists():
        try:
            with path.open("r", encoding="utf-8") as f:
                rec = json.load(f)
            if not isinstance(rec, dict) or not isinstance(rec.get("snapshots"), list):
                raise ValueError("no list of snapshots in it")
        except (OSError, ValueError) as e:
            log(f"{username or uid}: {path.name} can't be read, left as it is: {e}")
            return False
    if username:
        rec["username"] = username

    point = {"t": now_iso, **snap}
    snaps = rec["snapshots"]
    if snaps and snaps[-1]["t"][:10] == today:
        snaps[-1] = point
    else:
        snaps.append(point)
    rec["snapshots"] = [s for s in snaps if s["t"] >= cutoff_iso]

    with path.open("w", encoding="utf-8") as f:
        json.dump(rec, f, separators=(",", ":"))
    return True


def main(argv):
    # A mistyped --dry-run must not become a real run.
    unknown = [a for a in argv if a != "--dry-run"]
    if unknown:
        log(f"unknown argument: {' '.join(unknown)}; only --dry-run is taken")
        return 2
    dry_run = bool(argv)
    started = time.monotonic()
    now = datetime.now(timezone.utc)
    now_iso = now.isoformat()
    today = now_iso[:10]
    cutoff_iso = (now - timedelta(days=RETENTION_DAYS)).isoformat()

    # No member list, no run: writing nothing beats guessing who's in.
    country_ids = fetch_member_countries()
    if not country_ids:
        log("alliance has no active member countries; aborting without changes")
        return 1
    names = fetch_country_names()

    # One country's listing failing shouldn't cost the others their day.
    ids, owner = [], {}
    for cid in country_ids:
        name = names.get(cid) or cid
        try:
            citizens = fetch_citizens(cid)
        except RuntimeError as e:
            log(f"{name}: citizen list failed, skipped this run: {e}")
            continue
        listed = [c["_id"] for c in citizens if isinstance(c, dict) and c.get("_id")]
        fresh = [u for u in listed if u not in owner]
        for u in fresh:
            owner[u] = name
        ids.extend(fresh)
        log(f"{name}: {len(fresh)} citizens")
    log(f"fetched {len(ids)} citizens of {len(country_ids)} member countries")
    # No citizens is a quiet day (or every listing failed, logged above), not
    # a failed job: nothing is written.
    if not ids:
        log("no citizens returned; nothing to write")
        return 0

    results = fetch_wealth_many(ids)

    if dry_run:
        for name in dict.fromkeys(owner.values()):
            members = []
            for u in (u for u in ids if owner[u] == name):
                username, snap = results.get(u, (None, None))
                members.append((username or u) + ("" if snap else " (no data)"))
            print(f"{name} ({len(members)}): " + ", ".join(sorted(members, key=str.lower)), flush=True)

    written = skipped = 0
    if not dry_run:
        WEALTH_DIR.mkdir(parents=True, exist_ok=True)
    for uid in ids:
        username, snap = results.get(uid, (None, None))
        if not snap:
            skipped += 1
            continue
        if not dry_run and not upsert(uid, username, snap, now_iso, today, cutoff_iso):
            skipped += 1
            continue
        written += 1

    verb = "would write" if dry_run else "wrote"
    log(f"done: {verb} {written} user files, skipped {skipped}; "
        f"{_requests} requests in {time.monotonic() - started:.1f}s")
    # Citizens listed and not one point: the day is missing for everyone.
    return 0 if written else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
