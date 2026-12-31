/*
 *  How busy the key pool is
 *
 *  Each isolate counts the requests it sends the game on the pool's keys, per
 *  minute, and adds the minutes that have ended to the `pool_load` table. The
 *  write adds to what is there, so a minute's row is the total over every
 *  isolate. The site shows the busiest minute of the day (UTC) against what
 *  the pool is allowed.
 *
 *  What one token is allowed comes from the game's `ratelimit-limit` response
 *  header. A dead or missing token is answered at the lower, anonymous limit,
 *  so one response proves nothing: the highest value seen is kept, and a lower
 *  one replaces it only once the higher has gone unseen for a day. It is
 *  stored beside the counts, so a new isolate has it before its first request.
 *
 *  An isolate writes at most once a minute, behind a response. Counts that
 *  could not be written are kept and go out with the next write. Those of an
 *  isolate that is shut down before its next request are lost.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const KEEP_ROWS_MINUTES = 2 * 1440;
// Minutes an isolate holds on to while the database refuses its writes.
const KEEP_UNSAVED_MINUTES = 60;
// How often an isolate tells the table that the limit it holds is still seen.
const LIMIT_CONFIRM_MS = 3_600_000;

const ADD_REQUESTS = `INSERT INTO pool_load (minute, requests) VALUES (?, ?)
  ON CONFLICT (minute) DO UPDATE SET requests = pool_load.requests + excluded.requests`;

// A lower limit only gets in once the stored one is a day older than it.
const SET_LIMIT = `INSERT INTO pool_limit (id, requests_per_token, seen_at) VALUES (1, ?, ?)
  ON CONFLICT (id) DO UPDATE SET
    requests_per_token = excluded.requests_per_token, seen_at = max(pool_limit.seen_at, excluded.seen_at)
  WHERE excluded.requests_per_token >= pool_limit.requests_per_token OR pool_limit.seen_at < ?`;

const BUSIEST = `SELECT minute, requests FROM pool_load WHERE minute >= ?
  ORDER BY requests DESC, minute DESC LIMIT 1`;

const minuteNow = () => Math.floor(Date.now() / MINUTE_MS);
// 2026-11-20T14:07Z for a minute counted from the epoch. Sorts as text.
const stamp = minute => `${new Date(minute * MINUTE_MS).toISOString().slice(0, 16)}Z`;
const iso = ms => new Date(ms).toISOString();

// One isolate's meter. Without a database binding it counts nothing.
export function loadMeter() {
  const unsaved = new Map(); // minute -> requests sent in it, not yet written
  const limit = { value: 0, seenAt: 0, saved: 0, savedAt: 0 };
  let saveAfter = 0;
  let saving = null;

  // A request is about to go to the game on a pool key.
  function sent(env) {
    if (!env.DB) return;
    const minute = minuteNow();
    unsaved.set(minute, (unsaved.get(minute) ?? 0) + 1);
  }

  // The `ratelimit-limit` header of a response to a pool key, if it had one.
  function limitSeen(header) {
    const value = parseInt(header, 10);
    if (!(value > 0)) return;
    const now = Date.now();
    if (value >= limit.value || now - limit.seenAt > DAY_MS) {
      limit.value = value;
      limit.seenAt = now;
    }
  }

  /*
   *  Writes the minutes that have ended, if a write is due. Runs on the
   *  request's context, since nothing else would keep the write alive.
   */
  function save(env, ctx) {
    if (!env.DB || !ctx || saving) return;
    const now = Date.now();
    if (now < saveAfter) return;
    const current = minuteNow();
    const ended = [...unsaved].filter(([minute]) => minute < current);
    if (!ended.length) return;
    saveAfter = now + MINUTE_MS;
    for (const [minute] of ended) unsaved.delete(minute);

    const { value, seenAt } = limit;
    const confirm = value > 0 && (value !== limit.saved || seenAt - limit.savedAt > LIMIT_CONFIRM_MS);
    // One batch is one transaction: the counts go in together or not at all.
    const write = async db => {
      const statements = ended.map(([minute, requests]) => db.prepare(ADD_REQUESTS).bind(stamp(minute), requests));
      statements.push(db.prepare('DELETE FROM pool_load WHERE minute < ?').bind(stamp(current - KEEP_ROWS_MINUTES)));
      if (confirm) statements.push(db.prepare(SET_LIMIT).bind(value, iso(seenAt), iso(seenAt - DAY_MS)));
      await db.batch(statements);
    };

    saving = write(env.DB)
      .then(() => {
        if (confirm) Object.assign(limit, { saved: value, savedAt: seenAt });
      })
      .catch(() => {
        const oldest = minuteNow() - KEEP_UNSAVED_MINUTES;
        for (const [minute, requests] of ended) {
          if (minute >= oldest) unsaved.set(minute, (unsaved.get(minute) ?? 0) + requests);
        }
      })
      .finally(() => { saving = null; });
    ctx.waitUntil(saving);
  }

  /*
   *  The day's busiest minute across every isolate, and what one token is
   *  allowed a minute: null until some response has said. Throws when the
   *  database fails.
   */
  async function read(env) {
    const db = env.DB;
    const [top, stored] = await db.batch([
      db.prepare(BUSIEST).bind(`${iso(Date.now()).slice(0, 10)}T00:00Z`),
      db.prepare('SELECT requests_per_token FROM pool_limit WHERE id = 1'),
    ]);
    const busiest = top.results[0];
    return {
      requestsPerToken: Math.max(stored.results[0]?.requests_per_token ?? 0, limit.value) || null,
      busiest: { requests: busiest?.requests ?? 0, minute: busiest?.minute ?? null },
    };
  }

  return { sent, limitSeen, save, read };
}
